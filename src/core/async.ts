/** Small promise and abort-signal helpers. */

/** A promise and the function that resolves it. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A controller that aborts with its parent. `unfollow` stops listening to the parent. */
export function followAbort(parent: AbortSignal | undefined): { controller: AbortController; unfollow: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  return { controller, unfollow: () => parent?.removeEventListener("abort", onAbort) };
}
