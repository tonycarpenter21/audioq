/**
 * @fileoverview Tests for createChannelStore: the subscribe/getSnapshot contract used by React's
 * useSyncExternalStore and Svelte stores.
 */
import {
  createAudioQueue,
  destroyAllChannels,
  getAllChannelsInfo,
  pauseChannel,
  queueAudio,
  resumeChannel,
  setChannelVolume,
  setMuted,
  setPlaybackRate
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { getDefaultAudioQueue } from '../src/default-queue';
import { createChannelStore } from '../src/store';
import type { ChannelState } from '../src/store';
import { audioAt, callArg, flush, installFakeAudio } from './helpers/fake-audio';

let queue: AudioQueue;
const last = <T>(values: readonly T[]): T | undefined => values[values.length - 1];

beforeEach(() => {
  jest.useFakeTimers();
  installFakeAudio();
  queue = createAudioQueue({ logger: null });
});

afterEach(() => jest.useRealTimers());

describe('getSnapshot', () => {
  test('describes an empty channel without creating it', () => {
    const store = createChannelStore(3, queue);
    expect(store.getSnapshot()).toEqual({
      channelNumber: 3,
      current: null,
      isPaused: false,
      items: []
    });
    expect(getAllChannelsInfo(queue)).toEqual([]);
  });

  test('returns the same object until something changes, even without subscribers', async () => {
    const store = createChannelStore(0, queue);
    const empty = store.getSnapshot();
    expect(store.getSnapshot()).toBe(empty);
    await queueAudio(queue, '/a.mp3');
    const queued = store.getSnapshot();
    expect(queued).not.toBe(empty);
    expect(queued.items.map((item) => item.fileName)).toEqual(['a.mp3']);
    expect(store.getSnapshot()).toBe(queued);
  });

  test('uses the default queue when none is given', async () => {
    await destroyAllChannels(getDefaultAudioQueue());
    const store = createChannelStore();
    await queueAudio(getDefaultAudioQueue(), '/default.mp3');
    expect(store.getSnapshot().items[0]?.fileName).toBe('default.mp3');
    await destroyAllChannels(getDefaultAudioQueue());
  });

  test('rejects invalid channels', () => {
    expect(() => createChannelStore(-1, queue)).toThrow(RangeError);
    expect(() => createChannelStore(1.5, queue)).toThrow(RangeError);
    expect(() => createChannelStore(64, queue)).toThrow(RangeError);
  });
});

describe('subscribe', () => {
  test('delivers the current state right away (Svelte store contract)', () => {
    const store = createChannelStore(0, queue);
    const listener = jest.fn();
    store.subscribe(listener);
    expect(listener).toHaveBeenCalledWith(store.getSnapshot());
  });

  test('notifies on queue changes, start, progress, pause and resume', async () => {
    const store = createChannelStore(0, queue);
    const states: ChannelState[] = [];
    store.subscribe((state) => states.push(state));
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    expect(last(states)?.current?.fileName).toBe('a.mp3');
    expect(last(states)?.items).toHaveLength(2);

    audioAt(0).tick(2);
    expect(last(states)?.current?.currentTime).toBe(2000);

    await pauseChannel(queue);
    expect(last(states)?.isPaused).toBe(true);
    await resumeChannel(queue);
    expect(last(states)?.isPaused).toBe(false);

    audioAt(0).finish();
    await flush();
    expect(last(states)?.current?.fileName).toBe('b.mp3');
    expect(store.getSnapshot()).toBe(last(states));
  });

  test('does not notify when nothing visible changed', async () => {
    const store = createChannelStore(0, queue);
    await queueAudio(queue, '/a.mp3');
    await flush();
    audioAt(0).tick(1);
    const listener = jest.fn();
    store.subscribe(listener);
    listener.mockClear();
    audioAt(0).tick(1); // same position: a progress event, but the same state
    audioAt(0).fire('timeupdate');
    expect(listener).not.toHaveBeenCalled();
  });

  test('stops listening when the last subscriber leaves, and catches up on resubscribe', async () => {
    const store = createChannelStore(0, queue);
    const first = jest.fn();
    const second = jest.fn();
    const offFirst = store.subscribe(first);
    const offSecond = store.subscribe(second);
    offFirst();
    offFirst(); // unsubscribing twice is harmless
    await queueAudio(queue, '/a.mp3');
    expect(callArg(second, -1)).toMatchObject({
      items: [{ fileName: 'a.mp3' }]
    });
    expect(first).toHaveBeenCalledTimes(1);

    offSecond();
    second.mockClear();
    await queueAudio(queue, '/b.mp3');
    expect(second).not.toHaveBeenCalled();

    const third = jest.fn();
    store.subscribe(third);
    expect(third).toHaveBeenCalledTimes(1);
    expect((callArg(third) as ChannelState).items).toHaveLength(2);
  });

  test('only reacts to its own channel', async () => {
    const store = createChannelStore(1, queue);
    const listener = jest.fn();
    store.subscribe(listener);
    listener.mockClear();
    await queueAudio(queue, '/other.mp3', 0);
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('while the channel is paused', () => {
  const pausedStore = async (): Promise<{
    listener: jest.Mock;
    store: ReturnType<typeof createChannelStore>;
  }> => {
    await queueAudio(queue, '/a.mp3');
    await flush();
    await pauseChannel(queue, 0);
    const store = createChannelStore(0, queue);
    const listener = jest.fn();
    store.subscribe(listener);
    listener.mockClear();
    return { listener, store };
  };

  test('follows a volume change', async () => {
    const { listener, store } = await pausedStore();
    await setChannelVolume(queue, 0, 0.5);
    expect(store.getSnapshot().current?.volume).toBeCloseTo(0.5);
    expect(listener).toHaveBeenCalled();
  });

  test('follows muting', async () => {
    const { listener, store } = await pausedStore();
    setMuted(queue, true);
    expect(store.getSnapshot().current?.volume).toBe(0);
    expect(listener).toHaveBeenCalled();
  });

  test('follows a speed change', async () => {
    const { listener, store } = await pausedStore();
    setPlaybackRate(queue, 0, 1.5);
    expect(store.getSnapshot().current?.playbackRate).toBeCloseTo(1.5);
    expect(listener).toHaveBeenCalled();
  });
});

describe('destroyAllChannels', () => {
  test('a subscribed store keeps following the channel afterwards', async () => {
    const store = createChannelStore(0, queue);
    const listener = jest.fn();
    store.subscribe(listener);
    await queueAudio(queue, '/one.mp3');
    await flush();
    await destroyAllChannels(queue);
    expect(store.getSnapshot().current).toBeNull();
    await queueAudio(queue, '/two.mp3');
    await flush();
    expect(store.getSnapshot().current?.fileName).toBe('two.mp3');
    expect(listener).toHaveBeenLastCalledWith(store.getSnapshot());
  });
});
