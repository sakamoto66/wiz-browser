/** Closes a resource that a normal path and a shutdown hook can both reach, one time. */

/** `get` is read on each call, so the closer can be made before the resource is opened. */
export function closeOnce<T>(get: () => T | null, close: (target: T) => Promise<unknown>): () => Promise<void> {
  let closing: Promise<void> | null = null;
  return () => {
    const target = get();
    if (!target) return Promise.resolve();
    closing ??= close(target).then(
      () => {},
      () => {},
    );
    return closing;
  };
}
