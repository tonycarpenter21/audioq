/**
 * @fileoverview Tests for state shared by every copy of one audioq version on the page.
 */
import { VERSION, sharedValue } from '../src/shared-state';
import { getDefaultAudioQueue } from '../src/default-queue';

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
