/**
 * @fileoverview State shared by every copy of this audioq version on the page. An app can load
 * both builds (it imports audioq while a CommonJS dependency requires it); module-level state
 * would then exist twice, with two default queues. Values live on `globalThis` under a key that
 * names the version, because different versions' internals differ and must not mix.
 */

/** This package's version (the package-metadata gate keeps it equal to package.json's). */
export const VERSION = '3.0.0';

/** Values the global object refused; made on first need, so importing still does nothing. */
let unshared: Map<symbol, unknown> | undefined;

/**
 * Returns the value stored under `name` for this audioq version, creating it on first use.
 * Nothing is stored until it is first asked for, so importing audioq has no side effects.
 * A global object that cannot take properties (a hardened realm) leaves the value in this
 * module: audioq works there, and each build loaded on the page keeps its own state.
 * @param name - What the value is, e.g. 'defaultQueue'
 * @param create - Makes the value the first time
 * @returns The shared value
 */
export const sharedValue = <T>(name: string, create: () => T): T => {
  const key = Symbol.for(`audioq@${VERSION}:${name}`);
  const store = globalThis as unknown as Record<symbol, T | undefined>;
  const existing = store[key] ?? (unshared?.get(key) as T | undefined);
  if (existing !== undefined) return existing;
  const value = create();
  // Reading back is the test: Reflect.set reports a refusal instead of throwing, and some hosts
  // drop the write without reporting it.
  Reflect.set(store, key, value);
  if (store[key] !== value) (unshared ??= new Map()).set(key, value);
  return value;
};
