/**
 * The wrapper entry (worker-entry.ts) stashes the Worker env on globalThis
 * before delegating to the xmcp-built worker, because xmcp's WebMiddleware
 * and tool handlers do not receive env bindings directly.
 */
export function getWorkerEnv(): Record<string, unknown> {
  return (
    (globalThis as { __CANOPY_WORKER_ENV?: Record<string, unknown> })
      .__CANOPY_WORKER_ENV ?? {}
  );
}
