// Android shows one permission dialog at a time: the lens asks for the camera, then the photos.
let chain: Promise<unknown> = Promise.resolve();

export function oneAtATime<T>(ask: () => Promise<T>): Promise<T> {
  const next = chain.then(ask, ask);
  chain = next.catch(() => undefined);
  return next;
}
