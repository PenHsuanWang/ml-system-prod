/** Reusable AbortSignal composition for pairing caller cancellation with session lifetime. */

export interface CombinedAbortSignal {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

/**
 * Combine multiple optional AbortSignals into a single child AbortSignal.
 * Always call `dispose()` in a `finally` block to detach listeners cleanly.
 */
export function combineAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
): CombinedAbortSignal {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  const controller = new AbortController();

  for (const source of active) {
    if (source.aborted) {
      controller.abort(source.reason);
      return { signal: controller.signal, dispose: () => undefined };
    }
  }

  const handlers: Array<{ readonly source: AbortSignal; readonly onAbort: () => void }> = [];
  for (const source of active) {
    const onAbort = (): void => {
      controller.abort(source.reason);
    };
    source.addEventListener("abort", onAbort, { once: true });
    handlers.push({ source, onAbort });
  }

  return {
    signal: controller.signal,
    dispose: () => {
      for (const { source, onAbort } of handlers) {
        source.removeEventListener("abort", onAbort);
      }
      handlers.length = 0;
    },
  };
}
