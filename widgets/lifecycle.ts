// The widget lifecycle as one explicit state machine. Pure: no DOM, no host
// APIs. bridge.ts translates host messages into events, calls transition(),
// and runs the side effect (render or failure message) for the new state.
//
// Model-checked by widgets/lifecycle.model.ts (`npm run check:states`).
// Rerun it after any change to this file, a new host event, or a change in
// what a host can send.

/** Why the widget gave up waiting for a result. */
export type FailReason =
  | "tool-error" // the tool call returned isError (no structuredContent)
  | "cancelled" // the host cancelled the tool call
  | "host-error" // the host rejected the ui/initialize handshake
  | "render-error"; // rendering the result threw

export type WidgetState =
  /** Skeleton on screen, waiting for this call's result. */
  | { status: "loading" }
  /** This call's structuredContent was rendered (content or an empty state). */
  | { status: "shown"; output: unknown }
  /** A failure message is on screen. */
  | { status: "failed"; reason: FailReason };

export type WidgetEvent =
  /** The host delivered structuredContent (any host, any delivery path). */
  | { type: "output"; output: unknown }
  /** MCP Apps tool-result with isError and no structuredContent. */
  | { type: "toolError" }
  /** MCP Apps ui/notifications/tool-cancelled. */
  | { type: "cancelled" }
  /** MCP Apps ui/initialize answered with a JSON-RPC error. */
  | { type: "initFailed" }
  /** The widget's render function threw. */
  | { type: "renderFailed" };

export const initialState: WidgetState = { status: "loading" };

/**
 * Decide every (state, event) pair. Returns the same object when the event is
 * ignored, so callers can skip side effects with `next === state`.
 */
export function transition(state: WidgetState, event: WidgetEvent): WidgetState {
  switch (state.status) {
    case "loading":
      switch (event.type) {
        // First result wins: a widget belongs to exactly one tool call, and
        // ChatGPT may broadcast a later call's toolOutput (commit 70b3f53).
        case "output":
          return { status: "shown", output: event.output };
        case "toolError":
          return { status: "failed", reason: "tool-error" };
        case "cancelled":
          return { status: "failed", reason: "cancelled" };
        case "initFailed":
          return { status: "failed", reason: "host-error" };
        case "renderFailed": // nothing rendered yet
          return state;
        default:
          return unreachable(event);
      }
    case "shown":
      switch (event.type) {
        case "renderFailed":
          return { status: "failed", reason: "render-error" };
        case "output": // a later call's broadcast, or a duplicate
        case "toolError":
        case "cancelled":
        case "initFailed":
          return state;
        default:
          return unreachable(event);
      }
    case "failed": // final: nothing replaces a failure message
      return state;
    default:
      return unreachable(state);
  }
}

function unreachable(value: never): never {
  throw new Error(`Unhandled widget lifecycle case: ${JSON.stringify(value)}`);
}
