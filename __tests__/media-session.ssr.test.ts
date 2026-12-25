/**
 * @jest-environment node
 */
import { connectMediaSession } from '../src/media-session';

describe('connectMediaSession without a browser', () => {
  test('without navigator: returns a no-op and creates no shared state', () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    delete (globalThis as { navigator?: unknown }).navigator;
    try {
      expect(typeof navigator).toBe('undefined');
      const disconnect = connectMediaSession({ channel: 99 });
      expect(() => disconnect()).not.toThrow();
      const symbols = Object.getOwnPropertySymbols(globalThis).map((symbol) => String(symbol));
      expect(symbols.filter((name) => name.includes('audioq@'))).toEqual([]);
    } finally {
      if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    }
  });

  test('with a navigator that has no mediaSession: returns a no-op', () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    try {
      const disconnect = connectMediaSession();
      expect(() => disconnect()).not.toThrow();
    } finally {
      if (saved) Object.defineProperty(globalThis, 'navigator', saved);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });
});
