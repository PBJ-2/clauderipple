// Backpressure for a response a provider adapter streams to the client.
//
// The native relay in proxy.ts pauses the upstream when `res.write` says the client is not keeping
// up and resumes it on `drain`. The translated paths read the upstream with `reader.read()` in a
// loop, so the same contract is a wait before the next read: while the client's socket buffer is
// full, no more upstream is pulled, and a keepalive is not queued behind bytes that cannot move.
// Without it a slow or stalled client let every chunk the model produced pile up in memory.

import type http from "node:http";

type Sink = Pick<http.ServerResponse, "writableNeedDrain" | "writableEnded" | "destroyed" | "once" | "off">;

/** True when the client's socket buffer is full: the next write would only queue behind it. */
export function backpressured(res: Pick<http.ServerResponse, "writableNeedDrain" | "writableEnded" | "destroyed">): boolean {
  return res.writableNeedDrain && !res.writableEnded && !res.destroyed;
}

/**
 * Resolves once the client has taken what was written (`drain`), or the response can take nothing
 * more (`close`, `error`): a client that left must not leave the read loop waiting for a drain that
 * will never come. Resolves at once when nothing is waiting to drain.
 */
export function drained(res: Sink): Promise<void> {
  if (!backpressured(res)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

/**
 * A keepalive is for a quiet stream. One that is backpressured is not quiet — the client has bytes
 * it has not read yet — so the ping is skipped instead of growing the buffer.
 */
export function mayPing(res: Pick<http.ServerResponse, "writableNeedDrain" | "writableEnded" | "destroyed">): boolean {
  return !res.writableEnded && !res.destroyed && !res.writableNeedDrain;
}
