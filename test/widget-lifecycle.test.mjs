// Drive the real widget bundles (widgets/*.ts via esbuild) through host event
// orderings, in a node:vm context with a minimal fake DOM. Each scenario is a
// trace from the widget lifecycle model (widgets/lifecycle.model.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundles = new Map();
async function bundle(name) {
  if (!bundles.has(name)) {
    const result = await build({
      entryPoints: [fileURLToPath(new URL(`../widgets/${name}.ts`, import.meta.url))],
      bundle: true,
      format: "iife",
      target: "es2020",
      write: false,
    });
    bundles.set(name, result.outputFiles[0].text);
  }
  return bundles.get(name);
}

function element() {
  const listeners = {};
  return {
    innerHTML: "",
    dataset: {},
    classList: { contains: () => false },
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    querySelector: () => null,
    querySelectorAll: () => [],
    listeners,
  };
}

/**
 * Load a widget in a fake iframe. `host` is "mcp" (JSON-RPC postMessage
 * bridge) or "openai" (window.openai globals with `toolOutput`).
 */
async function loadWidget(name, host, { toolOutput = null } = {}) {
  const root = element();
  const windowListeners = {};
  const posted = [];
  const parent = { postMessage: (msg) => posted.push(msg) };
  const window = {
    parent,
    addEventListener: (type, fn) => (windowListeners[type] ??= []).push(fn),
    matchMedia: () => ({ matches: false }),
    open: () => {},
  };
  if (host === "openai") window.openai = { toolOutput, theme: "light" };
  const context = vm.createContext({
    window,
    document: {
      getElementById: (id) => (id === "root" ? root : null),
      documentElement: { dataset: {}, scrollHeight: 100 },
      body: {},
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    console,
  });
  vm.runInContext(await bundle(name), context);
  const fire = (type, event) => {
    for (const fn of windowListeners[type] ?? []) fn(event);
  };
  return {
    root,
    posted,
    /** Host → widget JSON-RPC message (MCP Apps). */
    hostSends: (data) => fire("message", { source: parent, data: { jsonrpc: "2.0", ...data } }),
    /** ChatGPT openai:set_globals event. */
    setGlobals: (globals) => fire("openai:set_globals", { detail: { globals } }),
    isSkeleton: () => root.innerHTML.includes('class="skel"'),
  };
}

const searchOutput = (titles) => ({
  data: {
    amazonProductSearchResults: {
      productResults: {
        results: titles.map((title, i) => ({ asin: `A${i}`, title })),
        pageInfo: { totalResults: titles.length },
      },
    },
  },
});
// What the server sends when a tool handler throws (api-client.ts on a non-200).
const errorResult = {
  isError: true,
  content: [{ type: "text", text: "API request failed: 500 Internal Server Error" }],
};
const initResult = { protocolVersion: "2026-01-26", hostContext: { theme: "light" } };

const LOAD_ERROR = "Couldn’t load search results from Amazon. Try again in a moment.";

test("MCP Apps: a data result replaces the skeleton", async () => {
  const w = await loadWidget("search", "mcp");
  assert.ok(w.isSkeleton());
  w.hostSends({ id: 1, result: initResult });
  w.hostSends({ method: "ui/notifications/tool-result", params: { structuredContent: searchOutput(["Mine"]) } });
  assert.ok(!w.isSkeleton());
  assert.match(w.root.innerHTML, /Mine/);
});

test("MCP Apps: the first result wins", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: initResult });
  w.hostSends({ method: "ui/notifications/tool-result", params: { structuredContent: searchOutput(["First"]) } });
  w.hostSends({ method: "ui/notifications/tool-result", params: { structuredContent: searchOutput(["Second"]) } });
  assert.match(w.root.innerHTML, /First/);
  assert.doesNotMatch(w.root.innerHTML, /Second/);
});

// B1. Trace: toolFinishes("error") → load("mcp") → hostAnswersInit("ok") → hostSendsToolResult
test("MCP Apps: an errored tool result shows the load error", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: initResult });
  w.hostSends({ method: "ui/notifications/tool-result", params: errorResult });
  assert.ok(!w.isSkeleton(), "skeleton still shown after an isError tool result");
  assert.ok(w.root.innerHTML.includes(LOAD_ERROR));
});

// Trace: toolFinishes("error") → load("mcp") → hostAnswersInit("okWithResult")
test("MCP Apps: an errored toolResult in the ui/initialize result shows the load error", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: { ...initResult, toolResult: errorResult } });
  assert.ok(!w.isSkeleton(), "skeleton still shown after an isError toolResult at init");
  assert.ok(w.root.innerHTML.includes(LOAD_ERROR));
});

test("MCP Apps: an errored tool result nested under `result` shows the load error", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: initResult });
  w.hostSends({ method: "ui/notifications/tool-result", params: { result: errorResult } });
  assert.ok(!w.isSkeleton());
  assert.ok(w.root.innerHTML.includes(LOAD_ERROR));
});

// B2. Trace: toolFinishes("cancelled") → load("mcp") → hostAnswersInit("ok") → hostSendsCancelled
test("MCP Apps: a cancelled tool call shows a cancellation notice", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: initResult });
  w.hostSends({ method: "ui/notifications/tool-cancelled", params: { reason: "user" } });
  assert.ok(!w.isSkeleton(), "skeleton still shown after tool-cancelled");
  assert.match(w.root.innerHTML, /Cancelled\./);
});

// B3. Trace: load("mcp") → hostAnswersInit("error")
test("MCP Apps: a ui/initialize error shows the load error", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, error: { code: -32602, message: "Unsupported protocol version" } });
  assert.ok(!w.isSkeleton(), "skeleton still shown after the init handshake failed");
  assert.ok(w.root.innerHTML.includes(LOAD_ERROR));
  assert.ok(!w.posted.some((m) => m.method === "ui/notifications/initialized"));
});

test("MCP Apps: a failure is final", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: initResult });
  w.hostSends({ method: "ui/notifications/tool-result", params: errorResult });
  w.hostSends({ method: "ui/notifications/tool-result", params: { structuredContent: searchOutput(["Late"]) } });
  assert.doesNotMatch(w.root.innerHTML, /Late/);
});

// B4. Trace: toolFinishes("badData") → load("mcp") → hostAnswersInit("ok") → hostSendsToolResult
test("a result whose render throws shows the load error", async () => {
  const w = await loadWidget("search", "mcp");
  w.hostSends({ id: 1, result: initResult });
  const output = searchOutput([]);
  output.data.amazonProductSearchResults.productResults.results = { unexpected: true }; // not an array
  const error = console.error;
  console.error = () => {};
  try {
    w.hostSends({ method: "ui/notifications/tool-result", params: { structuredContent: output } });
  } finally {
    console.error = error;
  }
  assert.ok(!w.isSkeleton(), "skeleton still shown after render threw");
  assert.ok(w.root.innerHTML.includes(LOAD_ERROR));
});

// B4's concrete cause: stripNulls (api-client.ts) keeps null array elements.
for (const [name, output, expected] of [
  ["search", searchOutput(["Fine"]), /Fine/],
  ["deals", { data: { amazonDeals: { productResults: { results: [{ title: "Deal" }] } } } }, /Deal/],
  ["bestsellers", { data: { amazonBestSellers: { productResults: { results: [{ title: "Best", rank: 1 }] } } } }, /Best/],
]) {
  test(`${name}: null result entries are skipped, the rest render`, async () => {
    const results = Object.values(output.data)[0].productResults.results;
    results.push(null);
    const w = await loadWidget(name, "mcp");
    w.hostSends({ id: 1, result: initResult });
    w.hostSends({ method: "ui/notifications/tool-result", params: { structuredContent: output } });
    assert.match(w.root.innerHTML, expected);
  });
}

test("ChatGPT: toolOutput present at boot renders", async () => {
  const w = await loadWidget("search", "openai", { toolOutput: searchOutput(["Mine"]) });
  assert.match(w.root.innerHTML, /Mine/);
  w.setGlobals({ toolOutput: searchOutput(["Later call"]) });
  assert.doesNotMatch(w.root.innerHTML, /Later call/);
});

// Accepted (B5, B6): ChatGPT gives the widget no signal that its call failed
// or that a toolOutput belongs to another call, and it is unconfirmed whether
// ChatGPT mounts widgets for failed calls at all. These document today's
// behavior; the model encodes the same assumption.
test("accepted B5: ChatGPT with no toolOutput keeps the skeleton", async () => {
  const w = await loadWidget("search", "openai", { toolOutput: null });
  w.setGlobals({ toolOutput: null, toolResponseMetadata: {} });
  assert.ok(w.isSkeleton());
});

test("accepted B6: ChatGPT renders the first toolOutput it sees", async () => {
  const w = await loadWidget("search", "openai", { toolOutput: null });
  w.setGlobals({ toolOutput: searchOutput(["Someone else's results"]) });
  assert.match(w.root.innerHTML, /Someone else/);
});
