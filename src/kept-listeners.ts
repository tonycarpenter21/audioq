/**
 * @fileoverview Marks listeners that audioq's own optional modules register (the lock-screen
 * controls and channel stores). Resets (`destroyAllChannels`, `destroyChannel`) and removing every
 * listener of a channel take an app's listeners away but keep these, so lock-screen controls and
 * stores keep following the queue. Kept apart so the emitter can check a listener without bundling
 * those modules.
 */

import { sharedValue } from './shared-state.js';

/** The marked listeners; shared by both builds, like the queue (see shared-state.ts). */
const kept = (): WeakSet<object> => sharedValue('keptListeners', () => new WeakSet());

/**
 * Marks a listener to be kept across resets.
 * @param callback - The listener, as passed to an `on*` function
 * @returns The same listener
 */
export const keepAcrossReset = <T extends object>(callback: T): T => {
  kept().add(callback);
  return callback;
};

/**
 * Whether a listener was marked with {@link keepAcrossReset}.
 * @param key - The listener (or the key it was registered with)
 * @returns True for a kept listener
 */
export const isKeptAcrossReset = (key: unknown): boolean =>
  (typeof key === 'function' || (typeof key === 'object' && key !== null)) && kept().has(key);
