/**
 * @fileoverview State shared by every copy of this audioq version on the page. An app can load
 * both builds (it imports audioq while a CommonJS dependency requires it); module-level state
 * would then exist twice, with two default queues. Values live on `globalThis` under a key that
 * names the version, because different versions' internals differ and must not mix.
 */

/** This package's version (the package-metadata gate keeps it equal to package.json's). */
export const VERSION = '3.0.0';

/**
 * Returns the value stored under `name` for this audioq version, creating it on first use.
 * Nothing is stored until it is first asked for, so importing audioq has no side effects.
 * @param name - What the value is, e.g. 'defaultQueue'
 * @param create - Makes the value the first time
 * @returns The shared value
 */
export const sharedValue = <T>(name: string, create: () => T): T => {
  const key = Symbol.for(`audioq@${VERSION}:${name}`);
  const store = globalThis as unknown as Record<symbol, T | undefined>;
  store[key] ??= create();
  return store[key];
};
