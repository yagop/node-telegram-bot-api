/**
 * Promises shared between concurrent updates, safe on runtimes that cancel work.
 *
 * Internal (not re-exported from the core entry). Cloudflare Workers cancels
 * whatever a request left unfinished when it ends, without running `catch` or
 * `finally`. A promise that request created can then never settle, and another
 * request awaiting it gets a rejection from the *runtime* instead (compatibility
 * date 2024-10-14 or later; before that the wait hangs). So cleanup that only
 * the creator performs is not enough: a waiter must be able to recover too.
 */

/** One run of the setup. `settled` is set by the run itself, never by a waiter. */
type Attempt = { settled: boolean; promise: Promise<void> };

/** A memoized setup: call `run` as often as needed, `reset` to forget it. */
export type SetupMemo = { run(): Promise<void>; reset(): void };

/**
 * Run `setup` once and share the result. A failure is not cached: everyone
 * waiting on that run sees it, and the next call retries. A run abandoned by a
 * cancelled request is discarded and started again by whoever was waiting.
 */
export function createSetupMemo(setup: () => Promise<void>): SetupMemo {
  let current: Attempt | undefined;

  function start(): Attempt {
    const attempt: Attempt = {
      settled: false,
      promise: setup().then(
        () => {
          attempt.settled = true;
        },
        (err: unknown) => {
          attempt.settled = true;
          if (current === attempt) {
            current = undefined;
          }
          throw err;
        }
      ),
    };
    current = attempt;
    return attempt;
  }

  return {
    async run(): Promise<void> {
      for (;;) {
        const attempt = current ?? start();
        try {
          return await attempt.promise;
        } catch (err) {
          if (attempt.settled) {
            throw err; // the setup itself failed
          }
          // The run never finished, so this rejection is the runtime's: its
          // request is gone. Only the first waiter discards it; the others find
          // the replacement already in place and join that one.
          if (current === attempt) {
            current = undefined;
          }
        }
      }
    },
    reset(): void {
      current = undefined;
    },
  };
}

/**
 * Serializes work per key within this process. Long-polling already dispatches
 * updates one at a time, but webhook invocations do not: without this, two
 * updates for one chat interleave read-modify-write and the later flush drops
 * the earlier one's mutations. Across processes there is no lock: two instances
 * handling updates for one chat are last-writer-wins.
 *
 * `tails` (the last queued work per key) is a parameter only for the tests.
 */
export function createKeyLock(
  tails: Map<string, Promise<void>> = new Map()
): <R>(key: string, fn: () => Promise<R>) => Promise<R> {
  return async function runExclusive<R>(key: string, fn: () => Promise<R>): Promise<R> {
    // Our own code never rejects a tail (`mine` always resolves in the `finally`
    // below). A rejection means the holder's request was cancelled: it no longer
    // runs, so the lock is free.
    const prev = (tails.get(key) ?? Promise.resolve()).catch(() => {});
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      // Nothing queued behind us (the map still holds our tail) -> drop the entry
      // so the map does not grow with every key ever seen. Runs synchronously
      // with `release()`, so no waiter can slip in between.
      if (tails.get(key) === tail) {
        tails.delete(key);
      }
    }
  };
}
