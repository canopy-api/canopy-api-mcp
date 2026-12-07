// Model of the widget lifecycle, checked with the `tla` model checker:
//
//   npm run check:states
//
// The widget side is the real transition() from lifecycle.ts. This file holds
// only the host environment (which host, the tool call's outcome, what the
// host has sent) and the properties. A postMessage channel is FIFO, so a host
// send is modeled as the widget handling the message in the same step.
// bridge.ts is the glue between the two: it maps each host message to the
// event used below, and runs render on entering "shown" (a throw sends
// renderFailed).
//
// Rerun after: any change to transition(), a new event or state, a change in
// how bridge.ts maps host messages to events, or a host that can send
// something new.
//
// Bounds: one widget, one tool call, one host, at most one broadcast of
// another call's output. Not part of the build (esbuild only bundles the
// widget entries; tsconfig only includes src/).
import { initialState, transition, type WidgetEvent, type WidgetState } from "./lifecycle.ts";

interface Model {
  state: WidgetState;
}

type Host = "none" | "openai" | "mcp";
// Outcome of this widget's tool call. "badData" = structuredContent whose
// render throws (an unexpected shape).
type Call = "running" | "data" | "badData" | "error" | "cancelled";

let state: WidgetState = initialState;
let skeleton = false; // the skeleton is on screen (set by the widget entry before boot)
let host: Host = "none";
let call: Call = "running";
// MCP Apps environment
let init: "none" | "requested" | "ok" | "error" = "none";
let resultSent = false; // host sent tool-result / tool-cancelled for this call
// ChatGPT environment
let ownDelivered = false; // window.openai.toolOutput reflects this call's outcome
let foreignSent = false; // model-only bound: one later call's broadcast

// bridge.ts send(): transition, then the side effect for the new state.
function send(event: WidgetEvent) {
  const next = transition(state, event);
  if (next === state) return;
  state = next;
  if (next.status === "failed") {
    skeleton = false; // failure message replaces it
  } else if (next.status === "shown") {
    if (next.output === "bad") {
      // render threw before writing innerHTML
      const failed = transition(state, { type: "renderFailed" });
      if (failed !== state) {
        state = failed;
        skeleton = false;
      }
    } else {
      skeleton = false;
    }
  }
}

const ownOutput = () => (call === "badData" ? "bad" : "own");
const ownHasStructuredContent = () => call === "data" || call === "badData";

// The host finishes the tool call.
/** @fair */
export const toolFinishes = (k: "data" | "badData" | "error" | "cancelled") => {
  if (call !== "running") return;
  call = k;
};

// Widget document loads: the entry sets the skeleton, then boot().
export const load = (h: "openai" | "mcp") => {
  if (host !== "none") return;
  host = h;
  skeleton = true;
  if (h === "openai") {
    if (call !== "running") ownDelivered = true;
    if (ownHasStructuredContent()) send({ type: "output", output: ownOutput() });
  } else {
    init = "requested";
  }
};

// ChatGPT: openai:set_globals with this call's toolOutput (null on error).
/** @fair */
export const openaiOwnGlobals = () => {
  if (host !== "openai" || call === "running" || ownDelivered) return;
  ownDelivered = true;
  if (ownHasStructuredContent()) send({ type: "output", output: ownOutput() });
};

// ChatGPT broadcasts a later call's toolOutput (commit 70b3f53). Assumption:
// only after this call finished (ChatGPT runs a turn's calls in sequence).
export const openaiForeignGlobals = () => {
  if (host !== "openai" || !ownDelivered || foreignSent) return;
  foreignSent = true;
  send({ type: "output", output: "foreign" });
};

// MCP Apps: host answers ui/initialize; some hosts include the toolResult.
/** @fair */
export const hostAnswersInit = (r: "ok" | "okWithResult" | "error") => {
  if (host !== "mcp" || init !== "requested") return;
  // A toolResult exists only once the call finished, and not for a cancelled one.
  if (r === "okWithResult" && (call === "running" || call === "cancelled")) return;
  if (r === "error") {
    init = "error";
    send({ type: "initFailed" });
    return;
  }
  init = "ok";
  if (r === "okWithResult") {
    resultSent = true;
    if (ownHasStructuredContent()) send({ type: "output", output: ownOutput() });
    else if (call === "error") send({ type: "toolError" });
  }
};

// MCP Apps: ui/notifications/tool-result, sent only after initialized.
/** @fair */
export const hostSendsToolResult = () => {
  if (host !== "mcp" || init !== "ok" || resultSent) return;
  if (call === "running" || call === "cancelled") return;
  resultSent = true;
  if (ownHasStructuredContent()) send({ type: "output", output: ownOutput() });
  else send({ type: "toolError" });
};

// MCP Apps: ui/notifications/tool-cancelled.
/** @fair */
export const hostSendsCancelled = () => {
  if (host !== "mcp" || init !== "ok" || resultSent || call !== "cancelled") return;
  resultSent = true;
  send({ type: "cancelled" });
};

// The host has delivered this call's outcome (after an init error it sends nothing).
const delivered = () =>
  host !== "none" &&
  call !== "running" &&
  (host === "openai" ? ownDelivered : init === "error" || resultSent);
// Nothing more the host will send.
/** @terminating */
export const hostDone = () => delivered() && (host !== "openai" || foreignSent);

// Accepted (B5/B6): on ChatGPT an errored call has no toolOutput and no other
// signal, so the widget can't leave loading, and a later call's broadcast is
// indistinguishable from its own. The rules below exempt exactly that case.
const chatGptErrored = () => host === "openai" && (call === "error" || call === "cancelled");

// The screen matches the state.
export const skeletonIffLoading = () => host === "none" || skeleton === (state.status === "loading");
// Rule 2: a widget only shows its own call's result.
export const onlyOwnResult = () =>
  chatGptErrored() || state.status !== "shown" || state.output !== "foreign";
// Rule 1: once the host has nothing more to send for this call, the skeleton is gone.
export const noSkeletonAfterDelivery = () => chatGptErrored() || !delivered() || !skeleton;
// Rule 3: shown content stays, and a failure is final.
/** @always */
export const shownStays = (before: Model) =>
  before.state.status !== "shown" ||
  (state.status === "shown" && state.output === before.state.output) ||
  (state.status === "failed" && state.reason === "render-error");
/** @always */
export const failedIsFinal = (before: Model) =>
  before.state.status !== "failed" ||
  (state.status === "failed" && state.reason === before.state.reason);
// Rule 1, liveness: the skeleton always goes away (outside the accepted case).
const resolved = () => !skeleton || chatGptErrored();
/** @leadsTo resolved */
export const skeletonResolves = () => skeleton;

// Probes: each claims a state is never reached and must be REACHABLE.
export const probeFailedToolError = () => !(state.status === "failed" && state.reason === "tool-error");
export const probeFailedCancelled = () => !(state.status === "failed" && state.reason === "cancelled");
export const probeFailedHostError = () => !(state.status === "failed" && state.reason === "host-error");
export const probeFailedRenderError = () => !(state.status === "failed" && state.reason === "render-error");
export const probeShownViaInitResult = () => !(state.status === "shown" && host === "mcp" && init === "ok" && resultSent);
export const probeShownOpenai = () => !(state.status === "shown" && host === "openai" && call === "data");
export const probeAcceptedForeign = () => !(state.status === "shown" && state.output === "foreign");
export const probeAcceptedChatGptLoading = () => !(chatGptErrored() && delivered() && state.status === "loading");
export const probeLoading = () => !(host !== "none" && state.status === "loading");
