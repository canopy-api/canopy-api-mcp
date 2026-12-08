// Host bridge shared by all widgets. Supports the ChatGPT Apps runtime
// (window.openai globals) and falls back to the open MCP Apps JSON-RPC
// postMessage bridge for other hosts.
import { currentLocale, emptyState, relocalizeNumbers, setLocale } from "./format";
import { initialState, transition, type WidgetEvent, type WidgetState } from "./lifecycle";

type OpenAiGlobals = {
  toolOutput?: unknown;
  theme?: string;
  locale?: string;
  safeArea?: { insets?: unknown };
  openExternal?: (opts: { href: string }) => void;
};

function openai(): OpenAiGlobals | undefined {
  return (window as unknown as { openai?: OpenAiGlobals }).openai;
}

/**
 * Apply the host-reported theme. This overrides the prefers-color-scheme
 * fallback in base.css — the chat surface's theme, not the OS appearance,
 * is what the widget must match.
 */
function applyTheme(theme: unknown): void {
  if (theme !== "dark" && theme !== "light") return;
  document.documentElement.dataset.theme = theme;
}

/** Send a JSON-RPC message to the MCP Apps host (the parent frame). */
function post(msg: Record<string, unknown>): void {
  window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
}

const INIT_ID = 1;
let nextRequestId = INIT_ID + 1;

/**
 * True once an MCP Apps host has advertised `hostCapabilities.openLinks` in
 * its `ui/initialize` result, i.e. it accepts `ui/open-link` requests.
 */
let hostOpensLinks = false;

/** The parts of the MCP Apps `HostContext` the widgets use. All optional. */
type HostContext = {
  theme?: unknown;
  styles?: { variables?: unknown; css?: { fonts?: unknown } };
  locale?: unknown;
  safeAreaInsets?: unknown;
};

/**
 * Pull the host context out of a host payload: the `ui/initialize` result
 * nests it under `hostContext`, while `host-context-changed` params are a
 * partial context themselves.
 */
function contextOf(value: unknown): HostContext {
  if (value == null || typeof value !== "object") return {};
  const obj = value as HostContext & { hostContext?: HostContext };
  return obj.hostContext && typeof obj.hostContext === "object" ? obj.hostContext : obj;
}

/**
 * Apply the host's standardized style variables (`--color-text-primary`,
 * `--font-sans`, …) to the document root. base.css reads them with the built-in
 * palette as the fallback, so a host that sends none changes nothing.
 */
function applyStyleVariables(variables: unknown): void {
  if (variables == null || typeof variables !== "object") return;
  // A light-dark() value the engine can't parse would make the variable invalid
  // at computed-value time, and var()'s fallback would not kick in. Skip those
  // so older WebViews keep the built-in palette.
  const lightDark = typeof CSS === "undefined" || CSS.supports("color", "light-dark(#000, #fff)");
  for (const [name, value] of Object.entries(variables)) {
    if (typeof value === "string" && /^--[a-z0-9-]+$/.test(name) && (lightDark || !value.includes("light-dark("))) {
      document.documentElement.style.setProperty(name, value);
    }
  }
}

/** Install the host's font CSS (`@font-face` / `@import` rules) so `--font-sans` resolves. */
function applyFonts(css: unknown): void {
  if (typeof css !== "string" || !css) return;
  let style = document.head.querySelector<HTMLStyleElement>("style[data-host-fonts]");
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("data-host-fonts", "");
    document.head.appendChild(style);
  }
  style.textContent = css;
}

/** Expose safe-area insets (pixels) as `--safe-*` variables; base.css pads #root with them. */
function applySafeArea(insets: unknown): void {
  if (insets == null || typeof insets !== "object") return;
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const px = (insets as Record<string, unknown>)[side];
    if (typeof px === "number" && Number.isFinite(px) && px >= 0) {
      document.documentElement.style.setProperty(`--safe-${side}`, `${px}px`);
    }
  }
}

/**
 * Apply a (possibly partial) host context: theme, style variables, fonts,
 * locale and safe-area insets. Fields the host left out are left as they are.
 * Returns true when the number-formatting locale changed; everything else is
 * CSS-only and needs no redraw.
 */
function applyHostContext(context: HostContext): boolean {
  applyTheme(context.theme);
  applyStyleVariables(context.styles?.variables);
  applyFonts(context.styles?.css?.fonts);
  applySafeArea(context.safeAreaInsets);
  const before = currentLocale();
  const locale = setLocale(context.locale);
  if (locale) document.documentElement.lang = locale;
  return locale !== undefined && locale !== before;
}

/** The ChatGPT globals that correspond to host-context fields. */
function openaiContext(globals: OpenAiGlobals): HostContext {
  return { theme: globals.theme, locale: globals.locale, safeAreaInsets: globals.safeArea?.insets };
}

/**
 * Boot the widget: translate host messages into lifecycle events (lifecycle.ts)
 * and run the side effect for each new state. `renderOutput` draws the tool's
 * structuredContent; a failure shows `loadError` (or a cancellation notice) in
 * `root`.
 */
export function boot(
  root: HTMLElement,
  renderOutput: (output: unknown) => void,
  loadError: string,
): void {
  // The only place the lifecycle state is written.
  let state: WidgetState = initialState;
  const send = (event: WidgetEvent): void => {
    const next = transition(state, event);
    if (next === state) return;
    state = next;
    if (next.status === "shown") {
      try {
        renderOutput(next.output);
      } catch (error) {
        console.error("[canopy widget] render failed:", error);
        send({ type: "renderFailed" });
      }
    } else if (next.status === "failed") {
      root.innerHTML = emptyState(next.reason === "cancelled" ? "Cancelled." : loadError);
    }
  };

  // A locale that arrives or changes after the render reformats the numbers
  // already on screen, in place. It never calls renderOutput again: the widget
  // keeps its own call's output (see "first result wins" in lifecycle.ts), and
  // a carousel keeps its scroll position. `resized` runs after the text changed.
  // Before the result is shown there are no numbers yet, and the first render
  // reads the new locale by itself.
  const applyContext = (context: HostContext, resized?: () => void): void => {
    if (!applyHostContext(context) || state.status !== "shown") return;
    relocalizeNumbers(root);
    refreshRails(root);
    resized?.();
  };

  const host = openai();
  if (host) {
    applyContext(openaiContext(host));
    if (host.toolOutput != null) send({ type: "output", output: host.toolOutput });
    window.addEventListener("openai:set_globals", (event) => {
      const globals = (event as CustomEvent<{ globals?: OpenAiGlobals }>).detail?.globals;
      if (!globals) return;
      applyContext(openaiContext(globals));
      if (globals.toolOutput != null) send({ type: "output", output: globals.toolOutput });
    });
    return;
  }

  // MCP Apps standard bridge (JSON-RPC over postMessage with the parent frame).
  const extract = (value: unknown): unknown => {
    if (value == null || typeof value !== "object") return undefined;
    const obj = value as Record<string, unknown>;
    return obj.structuredContent ?? (obj.result as Record<string, unknown> | undefined)?.structuredContent;
  };
  // Same two shapes as extract(): the result itself, or nested under `result`.
  const isError = (value: unknown): boolean => {
    if (value == null || typeof value !== "object") return false;
    const obj = value as { isError?: unknown; result?: { isError?: unknown } | null };
    return obj.isError === true || obj.result?.isError === true;
  };
  let lastHeight = 0;
  const reportSize = (force = false): void => {
    const height = Math.ceil(document.documentElement.scrollHeight);
    if (!force && height === lastHeight) return;
    lastHeight = height;
    post({ method: "ui/notifications/size-changed", params: { height } });
  };
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data as
      | { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown }
      | undefined;
    if (!data) return;
    if (data.id === INIT_ID) {
      if (data.result == null) {
        // The host rejected the handshake; per spec it won't send the result.
        if (data.error != null) send({ type: "initFailed" });
        return;
      }
      applyContext(contextOf(data.result));
      const capabilities = (data.result as { hostCapabilities?: { openLinks?: unknown } }).hostCapabilities;
      hostOpensLinks = capabilities?.openLinks != null && capabilities.openLinks !== false;
      post({ method: "ui/notifications/initialized", params: {} });
      // Hosts may drop size reports sent before the handshake completes (the
      // skeleton's first report), leaving a default-height iframe that scrolls.
      reportSize(true);
      const toolResult = (data.result as Record<string, unknown>).toolResult;
      const initial = extract(toolResult) ?? extract(data.result);
      if (initial != null) send({ type: "output", output: initial });
      else if (isError(toolResult) || isError(data.result)) send({ type: "toolError" });
      return;
    }
    if (data.method === "ui/notifications/tool-result") {
      const output = extract(data.params);
      if (output != null) send({ type: "output", output });
      else if (isError(data.params)) send({ type: "toolError" });
      return;
    }
    if (data.method === "ui/notifications/tool-cancelled") {
      send({ type: "cancelled" });
      return;
    }
    // Later changes (theme switch, new style variables) arrive as a partial context.
    if (data.method === "ui/notifications/host-context-changed") {
      // A locale change can rewrap a line of numbers, so report the height again.
      applyContext(contextOf(data.params), reportSize);
    }
  });
  // Report content height so hosts size the iframe to fit instead of leaving
  // blank space or clipping. ResizeObserver fires once on observe, covering
  // the initial size too.
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => reportSize()).observe(document.body);
  }
  post({
    id: INIT_ID,
    method: "ui/initialize",
    params: {
      appCapabilities: { availableDisplayModes: ["inline"] },
      appInfo: { name: "Canopy Amazon Widget", version: "1.0.0" },
      protocolVersion: "2026-01-26",
    },
  });
}

/**
 * Open an external URL through the host when possible: ChatGPT's
 * `openExternal`, or an MCP Apps `ui/open-link` request when the host
 * advertised support for it. `window.open` is only the last resort — it
 * depends on the host's iframe sandbox allowing popups.
 */
export function openLink(url: string): void {
  const host = openai();
  if (host?.openExternal) {
    host.openExternal({ href: url });
    return;
  }
  if (hostOpensLinks) {
    // The host may refuse (user denial, policy) with a JSON-RPC error. That
    // is its decision, so the reply is not awaited and there is no fallback.
    post({ id: nextRequestId++, method: "ui/open-link", params: { url } });
    return;
  }
  window.open(url, "_blank", "noopener");
}

/**
 * Set a rail's edge-fade mask from its scroll position, and enable/disable the
 * ‹ › nav buttons (railNavHtml) that share its parent. Buttons are hidden
 * entirely when everything fits.
 */
function syncRailFade(rail: HTMLElement): void {
  const max = rail.scrollWidth - rail.clientWidth;
  const left = max > 8 && rail.scrollLeft > 8;
  const right = max > 8 && rail.scrollLeft < max - 8;
  if (max <= 8) delete rail.dataset.fade;
  else rail.dataset.fade = left && right ? "lr" : left ? "l" : right ? "r" : "";
  rail.parentElement?.querySelectorAll<HTMLButtonElement>("[data-rail-nav]").forEach((button) => {
    button.hidden = max <= 8;
    button.disabled = button.dataset.railNav === "prev" ? !left : !right;
  });
}

/**
 * Keep `.rail` edge fades in sync. Call once at startup; refreshRails() must
 * be called after each render since innerHTML replaces the rail element.
 * Scroll doesn't bubble, so the listener runs in the capture phase.
 */
export function wireRails(root: HTMLElement): void {
  root.addEventListener(
    "scroll",
    (event) => {
      const target = event.target as HTMLElement;
      if (target.classList?.contains("rail")) syncRailFade(target);
    },
    true,
  );
  root.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-rail-nav]");
    const rail = root.querySelector<HTMLElement>(".rail"); // one rail per widget
    if (!button || !rail) return;
    const step = rail.clientWidth * 0.8 * (button.dataset.railNav === "prev" ? -1 : 1);
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    rail.scrollBy({ left: step, behavior: smooth ? "smooth" : "auto" });
  });
  window.addEventListener("resize", () => refreshRails(root));
}

export function refreshRails(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".rail").forEach(syncRailFade);
}

/**
 * True when a host API opens links for the widget (ChatGPT's `openExternal`,
 * or `ui/open-link` on an MCP Apps host that advertised it), false when
 * openLink would fall back to `window.open`.
 */
function hostHandlesLinks(): boolean {
  return Boolean(openai()?.openExternal) || hostOpensLinks;
}

/**
 * Delegate clicks on `a[href]` inside root to openLink, so links work in
 * sandboxed iframes that block default navigation.
 *
 * A new-tab gesture (Cmd/Ctrl/Shift-click, or a middle-click) is treated by
 * where the link would open:
 * - A host that opens links itself gets the gesture as an ordinary open
 *   request. The modifier is lost, since neither host API can carry one, but
 *   the click always reaches the host. Leaving it to the browser would only
 *   work where the iframe sandbox allows popups, would do nothing elsewhere,
 *   and would go around the host's say over which links open.
 * - With no host API the only way out is a popup, so the browser keeps the
 *   gesture and opens the background tab or new window the user asked for.
 *   That needs the same sandbox permission `window.open` does, so it never
 *   fails where a plain click would have worked.
 *
 * Middle-click arrives as `auxclick` (or as `click` with `button === 1` in
 * older WebKit), so both events are handled. Other buttons are left alone.
 */
export function wireLinks(root: HTMLElement): void {
  const onClick = (event: MouseEvent): void => {
    const middle = event.button === 1;
    if (event.type === "auxclick" ? !middle : event.button > 1) return;
    const anchor = (event.target as HTMLElement).closest("a[href]");
    if (!anchor) return;
    const newTabGesture = middle || event.metaKey || event.ctrlKey || event.shiftKey;
    if (newTabGesture && !hostHandlesLinks()) return;
    event.preventDefault();
    openLink((anchor as HTMLAnchorElement).href);
  };
  root.addEventListener("click", onClick);
  root.addEventListener("auxclick", onClick);
}
