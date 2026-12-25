/**
 * @fileoverview Tests for state shared by every copy of one audioq version on the page.
 */
import { VERSION, sharedValue } from '../src/shared-state';
import { getDefaultAudioQueue, getQueueConfig, offAudioStart } from '../src/default-queue';
import { isAudioPreloaded } from '../src/preload';
import { createChannelStore } from '../src/store';

const keyOf = (name: string): symbol => Symbol.for(`audioq@${VERSION}:${name}`);

/**
 * Makes the global object drop a write to one shared value, as a global that cannot take
 * properties refuses every write (the global of a Jest environment cannot be made non-extensible).
 * @returns Removes the refusal
 */
const refuseWrite = (name: string): (() => void) => {
  Object.defineProperty(globalThis, keyOf(name), { configurable: true, get: () => undefined });
  return () => {
    Reflect.deleteProperty(globalThis, keyOf(name));
  };
};

describe('sharedValue', () => {
  test('creates a value once and keeps it on globalThis under a key naming the version', () => {
    const create = jest.fn(() => ({ created: true }));
    const first = sharedValue('test-value', create);
    expect(sharedValue('test-value', create)).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
    const store = globalThis as unknown as Record<symbol, unknown>;
    expect(store[Symbol.for(`audioq@${VERSION}:test-value`)]).toBe(first);
  });

  test('the default queue is the shared value, so another build of this version finds it', () => {
    const queue = getDefaultAudioQueue();
    const store = globalThis as unknown as Record<symbol, unknown>;
    expect(store[Symbol.for(`audioq@${VERSION}:defaultQueue`)]).toBe(queue);
  });

  test('VERSION is the package version', () => {
    expect(VERSION).toBe(jest.requireActual<{ version: string }>('../package.json').version);
  });
});

describe('sharedValue when the global object refuses the write', () => {
  const restore: (() => void)[] = [];
  const refuse = (...names: string[]): void => {
    restore.push(...names.map(refuseWrite));
  };

  afterEach(() => {
    restore.splice(0).forEach((undo) => undo());
  });

  test('creates the value once and keeps it in the module', () => {
    refuse('refused-value');
    const create = jest.fn(() => ({ created: true }));
    const first = sharedValue('refused-value', create);
    expect(first).toEqual({ created: true });
    expect(sharedValue('refused-value', create)).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
    const store = globalThis as unknown as Record<symbol, unknown>;
    expect(store[keyOf('refused-value')]).toBeUndefined();
  });

  test('keeps refused values apart by name', () => {
    refuse('refused-one', 'refused-two');
    const one = sharedValue('refused-one', () => ({ name: 'one' }));
    const two = sharedValue('refused-two', () => ({ name: 'two' }));
    expect(two).not.toBe(one);
    expect(sharedValue('refused-one', () => ({ name: 'other' }))).toBe(one);
  });

  test('the default queue, listener removal, stores and the preload memory still work', () => {
    refuse('defaultQueue', 'keptListeners', 'memories');
    const queue = getDefaultAudioQueue();
    expect(getDefaultAudioQueue()).toBe(queue);
    expect(getQueueConfig().maxChannels).toBe(64);
    expect(() => offAudioStart(0)).not.toThrow();
    const unsubscribe = createChannelStore(0).subscribe(() => undefined);
    expect(unsubscribe).not.toThrow();
    expect(isAudioPreloaded('/a.mp3')).toBe(false);
  });
});
