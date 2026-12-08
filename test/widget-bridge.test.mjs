// Unit tests for the widget host bridge (widgets/bridge.ts), run against a
// stubbed iframe environment: a fake parent frame records what the widget
// posts and replays host messages to it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  entryPoints: [join(root, "widgets", "bridge.ts")],
  bundle: true,
  format: "esm",
  write: false,
});
const bundleDir = mkdtempSync(join(tmpdir(), "widget-bridge-"));
after(() => rmSync(bundleDir, { recursive: true, force: true }));
const bundlePath = join(bundleDir, "bridge.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);

let instance = 0;

/** Load a fresh copy of the bridge into a stubbed iframe environment. */
async function loadBridge({ openai } = {}) {
  const posted = [];
  const opened = [];
  const listeners = {};
  const parent = { postMessage: (msg) => posted.push(msg) };
  globalThis.window = {
    parent,
    openai,
    open: (url) => opened.push(url),
    addEventListener: (type, fn) => ((listeners[type] ??= []).push(fn)),
  };
  const vars = {};
  const styles = [];
  globalThis.document = {
    documentElement: {
      dataset: {},
      scrollHeight: 100,
      lang: "",
      style: { setProperty: (name, value) => (vars[name] = value) },
    },
    body: {},
    head: {
      querySelector: () => styles[0] ?? null,
      appendChild: (el) => styles.push(el),
    },
    createElement: () => ({ textContent: "", setAttribute() {} }),
  };
  const bridge = await import(`${pathToFileURL(bundlePath).href}?instance=${instance++}`);
  /** Deliver a message from the host (the parent frame) to the widget. */
  const fromHost = (data) => listeners.message?.forEach((fn) => fn({ source: parent, data }));
  const dispatch = (type, event) => listeners[type]?.forEach((fn) => fn(event));
  return { bridge, posted, opened, fromHost, dispatch, vars, styles, html: document.documentElement };
}

/** Boot the widget and complete the MCP Apps handshake with the given capabilities. */
async function bootWithHost(hostCapabilities, hostContext) {
  const env = await loadBridge();
  env.bridge.boot({ innerHTML: "" }, () => {}, "Could not load.");
  const init = env.posted.find((msg) => msg.method === "ui/initialize");
  assert.ok(init, "widget sends ui/initialize");
  env.fromHost({ jsonrpc: "2.0", id: init.id, result: { protocolVersion: "2026-01-26", hostCapabilities, hostContext } });
  return env;
}

test("openLink sends ui/open-link when the host advertises openLinks", async () => {
  const { bridge, posted, opened } = await bootWithHost({ openLinks: {} });
  bridge.openLink("https://www.amazon.com/dp/B0TEST");
  const request = posted.find((msg) => msg.method === "ui/open-link");
  assert.deepEqual(request?.params, { url: "https://www.amazon.com/dp/B0TEST" });
  assert.equal(request.jsonrpc, "2.0");
  assert.notEqual(request.id, undefined, "ui/open-link is a request, so it carries an id");
  assert.notEqual(request.id, posted.find((msg) => msg.method === "ui/initialize").id);
  assert.deepEqual(opened, [], "window.open is not used when the host opens links");
});

test("openLink does not fall back to window.open when the host refuses", async () => {
  const { bridge, posted, opened, fromHost } = await bootWithHost({ openLinks: {} });
  bridge.openLink("https://www.amazon.com/dp/B0TEST");
  const request = posted.find((msg) => msg.method === "ui/open-link");
  fromHost({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Link opening denied by user" } });
  assert.deepEqual(opened, []);
});

test("openLink falls back to window.open when the host does not advertise openLinks", async () => {
  const { bridge, posted, opened } = await bootWithHost({});
  bridge.openLink("https://www.amazon.com/dp/B0TEST");
  assert.equal(posted.some((msg) => msg.method === "ui/open-link"), false);
  assert.deepEqual(opened, ["https://www.amazon.com/dp/B0TEST"]);
});

test("openLink falls back to window.open before the handshake completes", async () => {
  const { bridge, posted, opened } = await loadBridge();
  bridge.boot({ innerHTML: "" }, () => {}, "Could not load.");
  bridge.openLink("https://www.amazon.com/dp/B0TEST");
  assert.equal(posted.some((msg) => msg.method === "ui/open-link"), false);
  assert.deepEqual(opened, ["https://www.amazon.com/dp/B0TEST"]);
});

test("openLink uses ChatGPT's openExternal when window.openai provides it", async () => {
  const external = [];
  const { bridge, posted, opened } = await loadBridge({
    openai: { openExternal: (opts) => external.push(opts) },
  });
  bridge.boot({ innerHTML: "" }, () => {}, "Could not load.");
  bridge.openLink("https://www.amazon.com/dp/B0TEST");
  assert.deepEqual(external, [{ href: "https://www.amazon.com/dp/B0TEST" }]);
  assert.deepEqual(posted, []);
  assert.deepEqual(opened, []);
});

/**
 * Wire link handling onto a stub root and return a `click(type, init)` that
 * dispatches a mouse event on a link inside it. The result says whether the
 * widget cancelled the browser's own handling.
 */
function wireStubLinks(bridge, href = "https://www.amazon.com/dp/B0TEST") {
  const handlers = {};
  bridge.wireLinks({ addEventListener: (type, fn) => ((handlers[type] ??= []).push(fn)) });
  const link = { href };
  return (type, init = {}, target = { closest: (selector) => (selector === "a[href]" ? link : null) }) => {
    const event = {
      type,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target,
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
      ...init,
    };
    handlers[type]?.forEach((fn) => fn(event));
    return event.prevented;
  };
}

/** The gestures a browser treats as "open this link somewhere else". */
const NEW_TAB_GESTURES = [
  ["Cmd-click", "click", { metaKey: true }],
  ["Ctrl-click", "click", { ctrlKey: true }],
  ["Shift-click", "click", { shiftKey: true }],
  ["middle-click", "auxclick", { button: 1 }],
  ["middle-click reported as click", "click", { button: 1 }],
];
const URL = "https://www.amazon.com/dp/B0TEST";

test("a plain link click is cancelled and opened through openLink on every path", async () => {
  const mcp = await bootWithHost({ openLinks: {} });
  assert.equal(wireStubLinks(mcp.bridge)("click"), true);
  assert.equal(mcp.posted.filter((msg) => msg.method === "ui/open-link").length, 1);

  const bare = await bootWithHost({});
  assert.equal(wireStubLinks(bare.bridge)("click"), true);
  assert.deepEqual(bare.opened, [URL]);
});

for (const [name, type, init] of NEW_TAB_GESTURES) {
  test(`${name} on a link asks an MCP Apps host that opens links, once`, async () => {
    const { bridge, posted, opened } = await bootWithHost({ openLinks: {} });
    assert.equal(wireStubLinks(bridge)(type, init), true, "the browser's own handling is cancelled");
    const requests = posted.filter((msg) => msg.method === "ui/open-link");
    assert.deepEqual(requests.map((msg) => msg.params), [{ url: URL }]);
    assert.deepEqual(opened, []);
  });

  test(`${name} on a link goes through ChatGPT's openExternal, once`, async () => {
    const external = [];
    const { bridge, opened } = await loadBridge({ openai: { openExternal: (opts) => external.push(opts) } });
    bridge.boot({ innerHTML: "" }, () => {}, "Could not load.");
    assert.equal(wireStubLinks(bridge)(type, init), true, "the browser's own handling is cancelled");
    assert.deepEqual(external, [{ href: URL }]);
    assert.deepEqual(opened, []);
  });

  test(`${name} on a link is left to the browser when no host API opens links`, async () => {
    const { bridge, posted, opened } = await bootWithHost({});
    assert.equal(wireStubLinks(bridge)(type, init), false, "the browser opens the tab itself");
    assert.equal(posted.some((msg) => msg.method === "ui/open-link"), false);
    assert.deepEqual(opened, [], "window.open is not called as well, which would open the link twice");
  });
}

test("a new-tab gesture before the handshake completes is left to the browser", async () => {
  const { bridge, posted, opened } = await loadBridge();
  bridge.boot({ innerHTML: "" }, () => {}, "Could not load.");
  assert.equal(wireStubLinks(bridge)("click", { metaKey: true }), false);
  assert.equal(posted.some((msg) => msg.method === "ui/open-link"), false);
  assert.deepEqual(opened, []);
});

test("right-click and other buttons on a link are never taken over", async () => {
  const { bridge, posted } = await bootWithHost({ openLinks: {} });
  const click = wireStubLinks(bridge);
  assert.equal(click("auxclick", { button: 2 }), false, "right-click keeps the context menu");
  assert.equal(click("auxclick", { button: 3 }), false);
  assert.equal(click("click", { button: 2 }), false);
  assert.equal(posted.some((msg) => msg.method === "ui/open-link"), false);
});

test("clicks and middle-clicks outside a link are ignored", async () => {
  const { bridge, posted } = await bootWithHost({ openLinks: {} });
  const click = wireStubLinks(bridge);
  const elsewhere = { closest: () => null };
  assert.equal(click("click", {}, elsewhere), false);
  assert.equal(click("auxclick", { button: 1 }, elsewhere), false);
  assert.equal(posted.some((msg) => msg.method === "ui/open-link"), false);
});

test("host context from ui/initialize sets theme, style variables, fonts, locale and safe area", async () => {
  const { vars, styles, html } = await bootWithHost({}, {
    theme: "dark",
    styles: {
      variables: {
        "--color-text-primary": "light-dark(#171717, #fafafa)",
        "--font-sans": "Inter, sans-serif",
        "--color-border-primary": undefined,
        "color; background:url(x)": "red",
      },
      css: { fonts: "@font-face { font-family: Inter; src: url(https://example.com/inter.woff2); }" },
    },
    locale: "de-DE",
    safeAreaInsets: { top: 0, right: 8, bottom: 20, left: 8 },
  });
  assert.equal(html.dataset.theme, "dark");
  assert.equal(html.lang, "de-DE");
  assert.deepEqual(vars, {
    "--color-text-primary": "light-dark(#171717, #fafafa)",
    "--font-sans": "Inter, sans-serif",
    "--safe-top": "0px",
    "--safe-right": "8px",
    "--safe-bottom": "20px",
    "--safe-left": "8px",
  });
  assert.equal(styles.length, 1);
  assert.match(styles[0].textContent, /font-family: Inter/);
});

test("host-context-changed merges a partial context without clearing the rest", async () => {
  const { vars, html, fromHost } = await bootWithHost({}, {
    theme: "light",
    styles: { variables: { "--color-text-primary": "#111111", "--font-sans": "Inter, sans-serif" } },
  });
  fromHost({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "dark" } });
  assert.equal(html.dataset.theme, "dark");
  assert.equal(vars["--color-text-primary"], "#111111", "variables survive a theme-only change");
  fromHost({
    jsonrpc: "2.0",
    method: "ui/notifications/host-context-changed",
    params: { styles: { variables: { "--color-text-primary": "#eeeeee" } } },
  });
  assert.equal(vars["--color-text-primary"], "#eeeeee");
  assert.equal(vars["--font-sans"], "Inter, sans-serif");
  assert.equal(html.dataset.theme, "dark", "theme survives a styles-only change");
});

test("a host that sends no context leaves the built-in look untouched", async () => {
  const { vars, styles, html } = await bootWithHost({});
  assert.deepEqual(vars, {});
  assert.equal(styles.length, 0);
  assert.equal(html.dataset.theme, undefined);
  assert.equal(html.lang, "");
});

test("ChatGPT globals supply theme, locale and safe area", async () => {
  const { bridge, vars, html, dispatch } = await loadBridge({
    openai: { theme: "dark", locale: "fr-FR", safeArea: { insets: { top: 0, right: 0, bottom: 34, left: 0 } } },
  });
  bridge.boot({ innerHTML: "" }, () => {}, "Could not load.");
  assert.equal(html.dataset.theme, "dark");
  assert.equal(html.lang, "fr-FR");
  assert.equal(vars["--safe-bottom"], "34px");
  dispatch("openai:set_globals", { detail: { globals: { theme: "light" } } });
  assert.equal(html.dataset.theme, "light");
  assert.equal(html.lang, "fr-FR", "locale survives a theme-only update");
});

/**
 * A fake widget root whose render puts two numHtml()-style nodes on screen
 * (49,280 and a compact 49.3K) inside a carousel scrolled to 240px. Records
 * every render and every query, so a test can tell an in-place number update
 * from a redraw.
 */
function numberWidget(html) {
  const renders = [];
  const queries = [];
  const node = (num, format, text) => ({
    dataset: format ? { num, numFormat: format } : { num },
    _text: text,
    get textContent() {
      return this._text;
    },
    set textContent(value) {
      this._text = value;
      html.scrollHeight = 140; // the longer text wrapped onto a second line
    },
  });
  const rail = {
    scrollLeft: 240,
    scrollWidth: 1200,
    clientWidth: 400,
    dataset: {},
    parentElement: { querySelectorAll: () => rail.buttons },
    buttons: [
      { dataset: { railNav: "prev" }, hidden: true, disabled: true },
      { dataset: { railNav: "next" }, hidden: true, disabled: true },
    ],
  };
  let nodes = [];
  const root = {
    innerHTML: "",
    querySelectorAll: (selector) => {
      queries.push(selector);
      return selector === "[data-num]" ? nodes : selector === ".rail" ? [rail] : [];
    },
  };
  const render = (output) => {
    renders.push(output);
    nodes = [node("49280", undefined, "49,280"), node("49280", "compact", "49.3K")];
  };
  return { root, render, renders, queries, rail, texts: () => nodes.map((n) => n.textContent) };
}

const sizeReports = (posted) =>
  posted.filter((msg) => msg.method === "ui/notifications/size-changed").map((msg) => msg.params.height);

/** Boot against an MCP Apps host in en-US and deliver the tool result. */
async function bootShownNumbers() {
  const env = await loadBridge();
  const widget = numberWidget(env.html);
  env.bridge.boot(widget.root, widget.render, "Could not load.");
  const init = env.posted.find((msg) => msg.method === "ui/initialize");
  env.fromHost({ jsonrpc: "2.0", id: init.id, result: { protocolVersion: "2026-01-26", hostContext: { locale: "en-US" } } });
  env.fromHost({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { call: "mine" } } });
  assert.deepEqual(widget.renders, [{ call: "mine" }]);
  assert.deepEqual(widget.queries, [], "a locale that arrives before the render needs no reformat");
  return { ...env, widget };
}

test("a locale change after the render reformats the numbers in place", async () => {
  const { widget, posted, html, fromHost } = await bootShownNumbers();
  const reportsBefore = sizeReports(posted).length;
  fromHost({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { locale: "de-DE" } });
  assert.deepEqual(widget.texts(), ["49.280", "49,3K"]);
  assert.equal(html.lang, "de-DE");
  assert.deepEqual(widget.renders, [{ call: "mine" }], "the widget is not drawn again");
  assert.equal(widget.rail.scrollLeft, 240, "the carousel keeps its scroll position");
  assert.deepEqual(
    widget.rail.buttons.map((b) => [b.hidden, b.disabled]),
    [[false, false], [false, false]],
    "scroll buttons match the scroll position",
  );
  assert.deepEqual(sizeReports(posted).slice(reportsBefore), [140], "the new height is reported to the host");
});

test("theme, style and safe-area changes do not touch the rendered numbers", async () => {
  const { widget, posted, fromHost } = await bootShownNumbers();
  const reportsBefore = sizeReports(posted).length;
  for (const params of [
    { theme: "dark" },
    { styles: { variables: { "--color-text-primary": "#eeeeee" } } },
    { safeAreaInsets: { top: 0, right: 0, bottom: 34, left: 0 } },
    { locale: "en-US" }, // the locale already in use
    { locale: "en_US" }, // same locale, underscore form
    { locale: "not a locale!" }, // rejected, so nothing changed
  ]) {
    fromHost({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params });
  }
  assert.deepEqual(widget.queries, []);
  assert.deepEqual(widget.texts(), ["49,280", "49.3K"]);
  assert.equal(widget.renders.length, 1);
  assert.equal(sizeReports(posted).length, reportsBefore);
});

test("a locale change before the result arrives waits for the first render", async () => {
  const env = await loadBridge();
  const widget = numberWidget(env.html);
  env.bridge.boot(widget.root, widget.render, "Could not load.");
  const init = env.posted.find((msg) => msg.method === "ui/initialize");
  env.fromHost({ jsonrpc: "2.0", id: init.id, result: { protocolVersion: "2026-01-26", hostContext: { locale: "en-US" } } });
  env.fromHost({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { locale: "de-DE" } });
  assert.deepEqual(widget.queries, [], "nothing to reformat while the skeleton is up");
  assert.equal(widget.renders.length, 0);
});

test("ChatGPT: a locale change reformats this widget's numbers and ignores a newer toolOutput", async () => {
  const env = await loadBridge({ openai: { locale: "en-US", toolOutput: { call: "mine" } } });
  const widget = numberWidget(env.html);
  env.bridge.boot(widget.root, widget.render, "Could not load.");
  assert.deepEqual(widget.renders, [{ call: "mine" }]);
  // ChatGPT broadcasts a later call's output together with the new locale.
  env.dispatch("openai:set_globals", { detail: { globals: { locale: "de-DE", toolOutput: { call: "later" } } } });
  assert.deepEqual(widget.texts(), ["49.280", "49,3K"]);
  assert.deepEqual(widget.renders, [{ call: "mine" }], "the later call's output is never drawn");
  assert.equal(widget.rail.scrollLeft, 240);
  env.dispatch("openai:set_globals", { detail: { globals: { theme: "dark" } } });
  assert.deepEqual(widget.queries, ["[data-num]", ".rail"], "a theme-only update reformats nothing");
});
