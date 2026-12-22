/**
 * @fileoverview Tests for marking listeners to be kept across resets.
 */
import { isKeptAcrossReset, keepAcrossReset } from '../src/kept-listeners';

describe('keepAcrossReset', () => {
  test('marks the listener it is given and returns it unchanged', () => {
    const listener = (): void => undefined;
    expect(isKeptAcrossReset(listener)).toBe(false);
    expect(keepAcrossReset(listener)).toBe(listener);
    expect(isKeptAcrossReset(listener)).toBe(true);
  });

  test('answers false for anything that was not marked, including non-objects', () => {
    expect(isKeptAcrossReset(() => undefined)).toBe(false);
    expect(isKeptAcrossReset({})).toBe(false);
    expect(isKeptAcrossReset(undefined)).toBe(false);
    expect(isKeptAcrossReset(null)).toBe(false);
    expect(isKeptAcrossReset('listener')).toBe(false);
  });
});
