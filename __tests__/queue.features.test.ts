/**
 * @fileoverview Tests for queue.ts playback features: Blob sources, metadata, interrupt, dedupe,
 * playback rate, start position, seeking, repeat modes, shuffle, gaps, history, external
 * pause/play, pause-when-hidden, loading state, muting and the debug log.
 */
import {
  clearHistory,
  createAudioQueue,
  destroyAllChannels,
  getAllChannelsPauseState,
  getChannelGap,
  getChannelVolume,
  getCurrentAudioInfo,
  getHistory,
  getPlaybackRate,
  getQueueConfig,
  getQueueItemInfo,
  getQueueLength,
  getQueueSnapshot,
  getRepeatMode,
  isChannelMuted,
  isChannelPaused,
  isMuted,
  onAudioComplete,
  onAudioError,
  onAudioPause,
  onAudioResume,
  onAudioStart,
  onQueueChange,
  pauseChannel,
  pauseWithFade,
  queueAudio,
  removeQueuedItem,
  resumeChannel,
  resumeWithFade,
  seekBy,
  seekTo,
  setChannelGap,
  setChannelMuted,
  setChannelVolume,
  setGlobalVolume,
  setMuted,
  setPlaybackRate,
  setQueueConfig,
  setRepeatMode,
  setVolumeDucking,
  shuffleQueue,
  stopAllAudioInChannel,
  stopCurrentAudioInChannel
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { AudioErrorType, FadeType } from '../src/types';
import type { QueueConfig } from '../src/types';
import {
  DESKTOP_UA,
  FakeAudio,
  IPHONE_UA,
  advance,
  audioAt,
  callArg,
  dropPlays,
  flush,
  installFakeAudio,
  installObjectUrls,
  removeAudioContext,
  restorePlays,
  setPageHidden,
  setUserAgent
} from './helpers/fake-audio';

const setup = (config: Partial<QueueConfig> = {}): AudioQueue =>
  createAudioQueue({ logger: null, ...config });

const names = (queue: AudioQueue, channel = 0): string[] =>
  getQueueSnapshot(queue, channel)?.items.map((item) => item.fileName) ?? [];

const playing = async (queue: AudioQueue, ...files: string[]): Promise<void> => {
  for (const file of files) await queueAudio(queue, file);
  await flush();
};

beforeEach(() => {
  jest.useFakeTimers();
  installFakeAudio();
  removeAudioContext();
  setUserAgent(DESKTOP_UA);
});

afterEach(() => {
  jest.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});

describe('Blob and File sources', () => {
  test('a Blob gets an object URL that is revoked when the item is released', async () => {
    const urls = installObjectUrls();
    const queue = setup();
    const item = await queueAudio(queue, new Blob(['x'], { type: 'audio/wav' }));
    expect(urls.create).toHaveBeenCalledTimes(1);
    expect(item.src).toMatch(/^blob:/);
    expect(audioAt(0).src).toBe(item.src);
    expect(urls.revoke).not.toHaveBeenCalled();
    await flush();
    audioAt(0).finish();
    await flush();
    expect(urls.revoke).toHaveBeenCalledWith(item.src);
  });

  test('a File keeps its name; a bare Blob uses metadata.title or "audio"', async () => {
    installObjectUrls();
    const queue = setup();
    await queueAudio(queue, new File(['x'], 'voice note.webm'));
    await queueAudio(queue, new Blob(['y']), 0, { metadata: { title: 'Reply 2' } });
    await queueAudio(queue, new Blob(['z']));
    expect(names(queue)).toEqual(['voice note.webm', 'Reply 2', 'audio']);
  });

  test('removed and stopped Blob items are revoked too', async () => {
    const urls = installObjectUrls();
    const queue = setup();
    await queueAudio(queue, new Blob(['a']));
    await queueAudio(queue, new Blob(['b']));
    await stopAllAudioInChannel(queue);
    expect(urls.revoke).toHaveBeenCalledTimes(2);
  });

  test('a Blob rejected for an invalid endAt or cue leaves no object URL behind', async () => {
    const urls = installObjectUrls();
    const queue = setup();
    await expect(
      queueAudio(queue, new Blob(['x']), 0, { endAt: 100, startAt: 500 })
    ).rejects.toThrow(RangeError);
    await expect(
      queueAudio(queue, new Blob(['x']), 0, { cues: [{ startMs: -1 }] })
    ).rejects.toThrow(RangeError);
    expect(urls.revoke).toHaveBeenCalledTimes(urls.create.mock.calls.length);
  });

  test('a Blob queued by a complete listener while everything is destroyed is released too', async () => {
    const urls = installObjectUrls();
    const queue = setup();
    onAudioComplete(queue, 0, () => void queueAudio(queue, new Blob(['next'])));
    await playing(queue, '/a.mp3');
    await destroyAllChannels(queue);
    await flush();
    expect(urls.create).toHaveBeenCalledTimes(1);
    expect(urls.revoke).toHaveBeenCalledTimes(1);
  });

  test('rejects values that are neither a URL nor a Blob', async () => {
    await expect(queueAudio(setup(), {} as unknown as string)).rejects.toThrow(TypeError);
  });
});

describe('metadata', () => {
  test('travels with the item through handle, snapshot, info, events and history', async () => {
    const queue = setup();
    const metadata = { artist: 'Ada', messageId: 'm-42', title: 'Welcome' };
    const seen: unknown[] = [];
    onAudioStart(queue, 0, (info) => seen.push(['start', info.metadata, info.id]));
    onAudioComplete(queue, 0, (info) => seen.push(['complete', info.metadata, info.playedMs]));
    const item = await queueAudio(queue, '/welcome.mp3', 0, { metadata });
    await flush();
    expect(item.metadata).toBe(metadata);
    expect(getQueueSnapshot(queue)?.items[0]?.metadata).toBe(metadata);
    expect(getCurrentAudioInfo(queue)?.metadata).toBe(metadata);
    audioAt(0).finish();
    await flush();
    expect(seen).toEqual([
      ['start', metadata, item.id],
      ['complete', metadata, 10000]
    ]);
    expect(getHistory(queue)[0]?.metadata).toBe(metadata);
  });

  test('is included in error events', async () => {
    const queue = setup();
    const errors = jest.fn();
    onAudioError(queue, 0, errors);
    await queueAudio(queue, '/broken.mp3', 0, { metadata: { title: 'Broken' } });
    audioAt(0).fail(4);
    expect(callArg(errors)).toMatchObject({ metadata: { title: 'Broken' } });
  });
});

describe('interrupt', () => {
  test('stops the current item, clears the channel, and plays the new one now', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await playing(queue, '/a.mp3', '/b.mp3', '/c.mp3');
    const waiting = getQueueSnapshot(queue)?.items[1];
    const urgent = await queueAudio(queue, '/urgent.mp3', 0, { interrupt: true });
    expect(names(queue)).toEqual(['urgent.mp3']);
    expect(callArg(complete)).toMatchObject({ fileName: 'a.mp3', reason: 'stopped' });
    expect(waiting?.fileName).toBe('b.mp3');
    await expect(urgent.started).resolves.toBe(true);
  });

  test('works on a paused channel and unpauses it', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    await queueAudio(queue, '/now.mp3', 0, { interrupt: true });
    expect(isChannelPaused(queue)).toBe(false);
    expect(getCurrentAudioInfo(queue)?.fileName).toBe('now.mp3');
  });

  test('on a paused channel fires resume for the item that plays', async () => {
    const queue = setup();
    const events: string[] = [];
    onAudioPause(queue, 0, (_channel, info) => events.push(`pause ${info.fileName}`));
    onAudioResume(queue, 0, (_channel, info) => events.push(`resume ${info.fileName}`));
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    await queueAudio(queue, '/now.mp3', 0, { interrupt: true });
    expect(events).toEqual(['pause a.mp3', 'resume now.mp3']);
  });

  test('plays the new item first, even when a complete listener queues a follow-up', async () => {
    const queue = setup();
    const remaining: number[] = [];
    onAudioComplete(queue, 0, (info) => {
      remaining.push(info.remainingInQueue);
      if (info.fileName === 'a.mp3') void queueAudio(queue, '/follow-up.mp3');
    });
    await playing(queue, '/a.mp3');
    await queueAudio(queue, '/barge-in.mp3', 0, { interrupt: true });
    await flush();
    expect(names(queue)).toEqual(['barge-in.mp3', 'follow-up.mp3']);
    expect(getCurrentAudioInfo(queue)?.isPlaying).toBe(true);
    // The interrupting item is what is left when the interrupted one completes.
    expect(remaining).toEqual([1]);
  });
});

describe('dedupeMs', () => {
  test('ignores the same source within the window', async () => {
    const queue = setup();
    const first = await queueAudio(queue, '/ping.mp3', 0, { dedupeMs: 1000 });
    const second = await queueAudio(queue, '/ping.mp3', 0, { dedupeMs: 1000 });
    expect(getQueueLength(queue)).toBe(1);
    await expect(second.finished).resolves.toBe('skipped');
    await expect(second.started).resolves.toBe(false);
    expect(second.id).not.toBe(first.id);
  });

  test('allows the source again after the window and never blocks other sources', async () => {
    const queue = setup();
    await queueAudio(queue, '/ping.mp3', 0, { dedupeMs: 1000 });
    await queueAudio(queue, '/other.mp3', 0, { dedupeMs: 1000 });
    jest.advanceTimersByTime(1001);
    await queueAudio(queue, '/ping.mp3', 0, { dedupeMs: 1000 });
    expect(names(queue)).toEqual(['ping.mp3', 'other.mp3', 'ping.mp3']);
  });

  test('is per channel, and relative and absolute URLs of the same file match', async () => {
    const queue = setup();
    await queueAudio(queue, '/ping.mp3', 0, { dedupeMs: 1000 });
    await queueAudio(queue, 'http://localhost/ping.mp3', 0, { dedupeMs: 1000 });
    await queueAudio(queue, '/ping.mp3', 1, { dedupeMs: 1000 });
    expect(getQueueLength(queue, 0)).toBe(1);
    expect(getQueueLength(queue, 1)).toBe(1);
  });

  test('does nothing without dedupeMs', async () => {
    const queue = setup();
    await queueAudio(queue, '/ping.mp3');
    await queueAudio(queue, '/ping.mp3');
    expect(getQueueLength(queue)).toBe(2);
  });
});

describe('playback rate', () => {
  test('item rate × channel rate is applied with pitch preserved', async () => {
    const queue = setup();
    setPlaybackRate(queue, 0, 2);
    await queueAudio(queue, '/a.mp3', 0, { playbackRate: 0.75 });
    expect(audioAt(0).playbackRate).toBeCloseTo(1.5);
    expect(audioAt(0).preservesPitch).toBe(true);
    expect(getCurrentAudioInfo(queue)?.playbackRate).toBeCloseTo(1.5);
    expect(getQueueItemInfo(queue, 0)?.playbackRate).toBe(0.75);
    setPlaybackRate(queue, 0, 1);
    expect(audioAt(0).playbackRate).toBeCloseTo(0.75);
  });

  test('rates are clamped to 0.25-4 and invalid values mean 1', async () => {
    const queue = setup();
    setPlaybackRate(queue, 0, 10);
    expect(getPlaybackRate(queue, 0)).toBe(4);
    setPlaybackRate(queue, 0, 0.01);
    expect(getPlaybackRate(queue, 0)).toBe(0.25);
    setPlaybackRate(queue, 0, NaN);
    expect(getPlaybackRate(queue, 0)).toBe(1);
    expect(getPlaybackRate(queue, 9)).toBe(1);
    await queueAudio(queue, '/a.mp3', 0, { playbackRate: Infinity });
    expect(getQueueItemInfo(queue, 0)?.playbackRate).toBe(1);
  });
});

describe('startAt and seeking', () => {
  test('startAt begins playback part-way through', async () => {
    const queue = setup();
    await queueAudio(queue, '/podcast.mp3', 0, { startAt: 90000 });
    expect(audioAt(0).currentTime).toBe(90);
  });

  test('startAt is reapplied when metadata loads, but not after playback started', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    const queue = setup();
    await queueAudio(queue, '/podcast.mp3', 0, { startAt: 5000 });
    const audio = audioAt(0);
    audio.currentTime = 0;
    audio.fire('loadedmetadata');
    expect(audio.currentTime).toBe(5);
    audio.startPlaying();
    audio.currentTime = 8;
    audio.fire('loadedmetadata');
    expect(audio.currentTime).toBe(8);
  });

  test('startAt ignores negative and invalid values', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3', 0, { startAt: -5 });
    await queueAudio(queue, '/b.mp3', 1, { startAt: NaN });
    expect(audioAt(0).currentTime).toBe(0);
    expect(audioAt(1).currentTime).toBe(0);
  });

  test('an unseekable element does not break startAt', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3', 0, { startAt: 1000, metadata: undefined });
    const audio = audioAt(0);
    Object.defineProperty(audio, 'currentTime', {
      configurable: true,
      get: () => 0,
      set: () => {
        throw new Error('InvalidStateError');
      }
    });
    expect(() => audio.fire('loadedmetadata')).not.toThrow();
  });

  test('seekTo clamps to the duration; seekBy moves relative to now', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    expect(seekTo(queue, 0, 4000)).toBe(true);
    expect(audioAt(0).currentTime).toBe(4);
    expect(seekBy(queue, 0, 15000)).toBe(true);
    expect(audioAt(0).currentTime).toBe(10);
    expect(seekBy(queue, 0, -30000)).toBe(true);
    expect(audioAt(0).currentTime).toBe(0);
  });

  test('seeking without an item or with an invalid position does nothing', async () => {
    const queue = setup();
    expect(seekTo(queue, 0, 1000)).toBe(false);
    expect(seekBy(queue, 0, 1000)).toBe(false);
    await playing(queue, '/a.mp3');
    expect(seekTo(queue, 0, NaN)).toBe(false);
    expect(seekBy(queue, 0, Infinity)).toBe(false);
  });

  test('seekTo works before the duration is known', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    const queue = setup();
    await queueAudio(queue, '/live.mp3');
    expect(seekTo(queue, 0, 3000)).toBe(true);
    expect(audioAt(0).currentTime).toBe(3);
  });

  test('startAt alone is a starting point: seeks and progress cover the whole file', async () => {
    const queue = setup();
    await queueAudio(queue, '/podcast.mp3', 0, { startAt: 5000 });
    await flush();
    expect(getCurrentAudioInfo(queue)?.progress).toBe(0.5);
    expect(seekBy(queue, 0, -3000)).toBe(true);
    expect(audioAt(0).currentTime).toBe(2);
    expect(seekTo(queue, 0, 0)).toBe(true);
    expect(audioAt(0).currentTime).toBe(0);
  });
});

describe('repeat modes', () => {
  test('"one" replays the current item, reporting each play-through', async () => {
    const queue = setup();
    const starts = jest.fn();
    const completes = jest.fn();
    onAudioStart(queue, 0, starts);
    onAudioComplete(queue, 0, completes);
    setRepeatMode(queue, 0, 'one');
    await playing(queue, '/loop.mp3', '/next.mp3');
    audioAt(0).finish();
    await flush();
    expect(names(queue)).toEqual(['loop.mp3', 'next.mp3']);
    expect(audioAt(0).playCalls).toBe(2);
    expect(audioAt(0).currentTime).toBe(0);
    expect(callArg(completes)).toMatchObject({ reason: 'ended', remainingInQueue: 1 });
    expect(starts).toHaveBeenCalledTimes(2);
    expect(getHistory(queue)).toHaveLength(1);
  });

  test('"all" moves each finished item to the end so the queue cycles', async () => {
    const queue = setup();
    setRepeatMode(queue, 0, 'all');
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish();
    await flush();
    expect(names(queue)).toEqual(['b.mp3', 'a.mp3']);
    FakeAudio.instances.find((audio) => audio.src.endsWith('b.mp3'))?.finish();
    await flush();
    expect(names(queue)).toEqual(['a.mp3', 'b.mp3']);
  });

  test('"all" keeps a Blob item playable across cycles and revokes its URL once', async () => {
    const urls = installObjectUrls();
    const queue = setup();
    setRepeatMode(queue, 0, 'all');
    await queueAudio(queue, new Blob(['a']));
    await flush();
    audioAt(0).finish();
    await flush();
    expect(urls.revoke).not.toHaveBeenCalled();
    expect(getQueueLength(queue)).toBe(1);
    setRepeatMode(queue, 0, 'off');
    audioAt(1).finish();
    await flush();
    expect(urls.revoke).toHaveBeenCalledTimes(1);
  });

  test('"all" keeps a skipped item in the rotation, but not a failed one', async () => {
    const queue = setup();
    setRepeatMode(queue, 0, 'all');
    await playing(queue, '/a.mp3', '/b.mp3', '/c.mp3');
    await stopCurrentAudioInChannel(queue); // what the lock screen's next button does
    expect(names(queue)).toEqual(['b.mp3', 'c.mp3', 'a.mp3']);
    audioAt(1).fail(4);
    expect(names(queue)).toEqual(['c.mp3', 'a.mp3']);
    await stopAllAudioInChannel(queue);
    expect(names(queue)).toEqual([]);
  });

  test('"all" with one item: skipping it plays it again from the start', async () => {
    const queue = setup();
    setRepeatMode(queue, 0, 'all');
    await playing(queue, '/a.mp3');
    audioAt(0).tick(4);
    await stopCurrentAudioInChannel(queue);
    await flush();
    expect(names(queue)).toEqual(['a.mp3']);
    expect(getCurrentAudioInfo(queue)).toMatchObject({ currentTime: 0, isPlaying: true });
  });

  test('validates the mode and reports the default', () => {
    const queue = setup();
    expect(getRepeatMode(queue, 3)).toBe('off');
    expect(() => setRepeatMode(queue, 0, 'sometimes' as 'one')).toThrow(RangeError);
    setRepeatMode(queue, 3, 'all');
    expect(getRepeatMode(queue, 3)).toBe('all');
  });
});

describe('shuffleQueue', () => {
  test('shuffles waiting items only, reproducibly with a custom random source', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3');
    const values = [0.9, 0.1, 0.5];
    const result = await shuffleQueue(queue, 0, () => values.shift() ?? 0);
    expect(result.success).toBe(true);
    expect(names(queue)[0]).toBe('a.mp3');
    expect([...names(queue)].sort()).toEqual(['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']);
    expect(names(queue)).toEqual(['a.mp3', 'c.mp3', 'b.mp3', 'd.mp3']);
  });

  test('with Math.random keeps every item', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3', '/e.mp3');
    await shuffleQueue(queue);
    expect([...names(queue)].sort()).toEqual(['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3']);
  });

  test('short queues and unknown channels are fine', async () => {
    const queue = setup();
    expect((await shuffleQueue(queue, 7)).updatedQueue?.totalItems).toBe(0);
    await playing(queue, '/a.mp3', '/b.mp3');
    const changes = jest.fn();
    onQueueChange(queue, 0, changes);
    await shuffleQueue(queue);
    expect(changes).not.toHaveBeenCalled();
  });
});

describe('gaps between items', () => {
  test('the next item waits gapMs before starting', async () => {
    const queue = setup();
    setChannelGap(queue, 0, 2000);
    expect(getChannelGap(queue, 0)).toBe(2000);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish();
    await flush();
    expect(audioAt(1).playCalls).toBe(0);
    await advance(1999, 500);
    expect(audioAt(1).playCalls).toBe(0);
    await advance(10, 10);
    expect(audioAt(1).playCalls).toBe(1);
  });

  test('pausing during a gap keeps the channel paused; resuming waits for the gap', async () => {
    const queue = setup();
    setChannelGap(queue, 0, 1000);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish();
    await flush();
    await pauseChannel(queue);
    await advance(1500, 500);
    expect(audioAt(1).playCalls).toBe(0);
    await resumeChannel(queue);
    expect(audioAt(1).playCalls).toBe(1);
  });

  test('resuming during a gap does not start early', async () => {
    const queue = setup();
    setChannelGap(queue, 0, 1000);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish();
    await flush();
    await pauseChannel(queue);
    await resumeChannel(queue);
    expect(audioAt(1).playCalls).toBe(0);
    await advance(1100, 100);
    expect(audioAt(1).playCalls).toBe(1);
  });

  test('stopping clears a pending gap', async () => {
    const queue = setup();
    setChannelGap(queue, 0, 1000);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish();
    await flush();
    await stopAllAudioInChannel(queue);
    await queueAudio(queue, '/c.mp3');
    expect(audioAt(2).playCalls).toBe(1);
  });

  test('no gap after the last item; invalid gaps are rejected', async () => {
    const queue = setup();
    setChannelGap(queue, 0, 1000);
    await playing(queue, '/a.mp3');
    audioAt(0).finish();
    await flush();
    await queueAudio(queue, '/b.mp3');
    expect(audioAt(1).playCalls).toBe(1);
    expect(() => setChannelGap(queue, 0, -1)).toThrow(RangeError);
    expect(() => setChannelGap(queue, 0, NaN)).toThrow(RangeError);
    expect(getChannelGap(queue, 5)).toBe(0);
  });

  test('a gap longer than a timer can wait is rejected (such a timer fires at once)', () => {
    const queue = setup();
    expect(() => setChannelGap(queue, 0, 2 ** 31)).toThrow(RangeError);
    expect(() => setChannelGap(queue, 0, Infinity)).toThrow(RangeError);
    setChannelGap(queue, 0, 2 ** 31 - 1);
    expect(getChannelGap(queue, 0)).toBe(2 ** 31 - 1);
  });

  test('with repeat "one", a segment is silent during the gap and then plays again', async () => {
    FakeAudio.mediaClock = true;
    const queue = setup();
    const starts = jest.fn();
    onAudioStart(queue, 0, starts);
    setRepeatMode(queue, 0, 'one');
    setChannelGap(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3', 0, { endAt: 2300, startAt: 2000 });
    await flush();
    await advance(320, 10); // the segment has ended; the gap is running
    expect(audioAt(0).paused).toBe(true);
    expect(audioAt(0).currentTime).toBe(2);
    await advance(1000, 10);
    expect(audioAt(0).paused).toBe(false);
    expect(starts).toHaveBeenCalledTimes(2);
  });
});

describe('history', () => {
  test('records finished items with reason and played time, oldest first', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3', '/b.mp3', '/c.mp3');
    audioAt(0).finish();
    await flush();
    audioAt(1).currentTime = 2.5;
    await stopCurrentAudioInChannel(queue);
    const history = getHistory(queue);
    expect(history.map((entry) => [entry.fileName, entry.reason, entry.playedMs])).toEqual([
      ['a.mp3', 'ended', 10000],
      ['b.mp3', 'stopped', 2500]
    ]);
    expect(history[0]).toMatchObject({ channelNumber: 0, src: 'http://localhost/a.mp3' });
    expect(typeof history[0]?.finishedAt).toBe('number');
  });

  test('playedMs is the audio that played, not the position reached', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    FakeAudio.mediaClock = true;
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/episode.mp3', 0, { startAt: 754000 });
    audioAt(0).startPlaying(3600);
    await advance(1000, 10);
    seekTo(queue, 0, 60000);
    await advance(500, 10);
    await stopCurrentAudioInChannel(queue);
    expect((callArg(complete) as { playedMs: number }).playedMs).toBeCloseTo(1500);
    expect(getHistory(queue)[0]?.playedMs).toBeCloseTo(1500);
  });

  test('playedMs is 0 for an item stopped before it started', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    const queue = setup();
    await queueAudio(queue, '/episode.mp3', 0, { startAt: 754000 });
    await stopCurrentAudioInChannel(queue);
    expect(getHistory(queue)[0]?.playedMs).toBe(0);
  });

  test('playedMs counts every pass of a looping file', async () => {
    const queue = setup();
    await queueAudio(queue, '/music.mp3', 0, { loop: true });
    await flush();
    const audio = audioAt(0);
    audio.tick(9.9);
    // The browser starts the 10 s file over by itself: a seek the engine did not make.
    audio.currentTime = 0;
    audio.fire('seeking');
    audio.fire('seeked');
    audio.tick(0.2);
    await stopCurrentAudioInChannel(queue);
    expect(getHistory(queue)[0]?.playedMs).toBeCloseTo(10200);
  });

  test('keeps at most historySize entries; 0 disables it', async () => {
    const queue = setup({ historySize: 2 });
    await playing(queue, '/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3');
    for (let i = 0; i < 3; i++) await stopCurrentAudioInChannel(queue);
    expect(getHistory(queue).map((entry) => entry.fileName)).toEqual(['b.mp3', 'c.mp3']);
    const off = setup({ historySize: 0 });
    await playing(off, '/a.mp3');
    await stopCurrentAudioInChannel(off);
    expect(getHistory(off)).toEqual([]);
  });

  test('errors and stopAll are recorded; removed items are not', async () => {
    const queue = setup();
    await playing(queue, '/bad.mp3', '/b.mp3', '/c.mp3');
    audioAt(0).fail(3);
    await removeQueuedItem(queue, 1);
    await stopAllAudioInChannel(queue);
    expect(getHistory(queue).map((entry) => [entry.fileName, entry.reason])).toEqual([
      ['bad.mp3', 'error'],
      ['b.mp3', 'stopped']
    ]);
  });

  test('getHistory returns a copy; clearHistory empties it; unknown channels are empty', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    await stopCurrentAudioInChannel(queue);
    getHistory(queue).pop();
    expect(getHistory(queue)).toHaveLength(1);
    clearHistory(queue);
    expect(getHistory(queue)).toEqual([]);
    expect(getHistory(queue, 9)).toEqual([]);
    clearHistory(queue, 9);
  });

  test('validates historySize', () => {
    expect(() => setup({ historySize: -1 })).toThrow(RangeError);
    expect(() => setup({ historySize: 1.5 })).toThrow(RangeError);
  });
});

describe('pauses and plays started outside audioq', () => {
  test('with debug on, OS pauses and plays are logged as such', async () => {
    const debug = jest.fn();
    const queue = setup({ debug: true, logger: { debug, error: jest.fn(), warn: jest.fn() } });
    await playing(queue, '/a.mp3');
    audioAt(0).externalPause();
    audioAt(0).externalPlay();
    expect(debug).toHaveBeenCalledWith(
      'audioq [channel 0] the browser or OS paused playback (not audioq)'
    );
    expect(debug).toHaveBeenCalledWith(
      'audioq [channel 0] the browser or OS resumed playback (not audioq)'
    );
  });

  test('an OS pause marks the channel paused and emits pause; resume works afterwards', async () => {
    const queue = setup();
    const pauses = jest.fn();
    onAudioPause(queue, 0, pauses);
    await playing(queue, '/a.mp3');
    audioAt(0).externalPause();
    expect(isChannelPaused(queue)).toBe(true);
    expect(pauses).toHaveBeenCalledTimes(1);
    await resumeChannel(queue);
    expect(audioAt(0).playCalls).toBe(2);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('an OS play (lock screen) marks the channel playing and emits resume', async () => {
    const queue = setup();
    const resumes = jest.fn();
    onAudioResume(queue, 0, resumes);
    await playing(queue, '/a.mp3');
    await pauseWithFade(queue, undefined, 0, 0);
    await pauseChannel(queue);
    audioAt(0).externalPlay();
    expect(isChannelPaused(queue)).toBe(false);
    expect(resumes).toHaveBeenCalledTimes(1);
    expect(audioAt(0).volume).toBe(1);
  });

  test('the pause browsers fire right before "ended" is not treated as a user pause', async () => {
    const queue = setup();
    const pauses = jest.fn();
    onAudioPause(queue, 0, pauses);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish();
    await flush();
    expect(pauses).not.toHaveBeenCalled();
    expect(getCurrentAudioInfo(queue)?.fileName).toBe('b.mp3');
  });

  test('our own pause does not produce a second pause event', async () => {
    const queue = setup();
    const pauses = jest.fn();
    onAudioPause(queue, 0, pauses);
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    expect(pauses).toHaveBeenCalledTimes(1);
  });

  test('resumeChannel restarts an element the browser paused on its own', async () => {
    const q = setup();
    await queueAudio(q, '/a.mp3');
    await flush();
    audioAt(0).pause(); // browser/OS pauses the element
    await flush();
    expect(getCurrentAudioInfo(q, 0)?.isPaused).toBe(true);
    expect(isChannelPaused(q, 0)).toBe(true); // state follows the element (was inconsistent)
    await resumeChannel(q, 0);
    expect(audioAt(0).playCalls).toBe(2);
  });
});

describe('pauseWhenHidden', () => {
  test('pauses playing channels while hidden and resumes them when visible', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await playing(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3', 1);
    await pauseChannel(queue, 1);
    setPageHidden(true);
    expect(getAllChannelsPauseState(queue)).toEqual([true, true]);
    setPageHidden(false);
    await flush();
    expect(getAllChannelsPauseState(queue)).toEqual([false, true]);
  });

  test('a channel resumed by the user while hidden is not touched on return', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await playing(queue, '/a.mp3');
    setPageHidden(true);
    await resumeChannel(queue);
    await pauseChannel(queue);
    setPageHidden(false);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('is off by default and can be toggled with setQueueConfig', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    setPageHidden(true);
    expect(isChannelPaused(queue)).toBe(false);
    setPageHidden(false);
    setQueueConfig(queue, { pauseWhenHidden: true });
    setQueueConfig(queue, { pauseWhenHidden: true });
    setPageHidden(true);
    expect(isChannelPaused(queue)).toBe(true);
    setPageHidden(false);
    await flush();
    setQueueConfig(queue, { pauseWhenHidden: false });
    setPageHidden(true);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('switched off while the page is hidden, the channels it paused play again', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await playing(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    await pauseChannel(queue, 1); // paused by the app: stays paused
    setPageHidden(true);
    expect(getAllChannelsPauseState(queue)).toEqual([true, true]);
    setQueueConfig(queue, { pauseWhenHidden: false });
    await flush();
    expect(getAllChannelsPauseState(queue)).toEqual([false, true]);
    expect(audioAt(0).paused).toBe(false);
    setPageHidden(false);
    await flush();
    expect(getAllChannelsPauseState(queue)).toEqual([false, true]);
  });
});

describe('loading state', () => {
  test('isLoading is true until the element has enough data', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    expect(getCurrentAudioInfo(queue)?.isLoading).toBe(true);
    audioAt(0).startPlaying();
    expect(getCurrentAudioInfo(queue)?.isLoading).toBe(false);
  });
});

describe('muting', () => {
  test('setMuted silences everything and restores the exact volumes', async () => {
    const queue = setup();
    await setChannelVolume(queue, 0, 0.6);
    await queueAudio(queue, '/a.mp3', 0, { volume: 0.5 });
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    setMuted(queue, true);
    expect(isMuted(queue)).toBe(true);
    expect(audioAt(0).volume).toBe(0);
    expect(audioAt(1).volume).toBe(0);
    expect(getChannelVolume(queue, 0)).toBe(0.6);
    expect(getCurrentAudioInfo(queue, 0)?.volume).toBe(0);
    expect(audioAt(0).paused).toBe(false); // muting is not pausing
    setMuted(queue, false);
    expect(isMuted(queue)).toBe(false);
    expect(audioAt(0).volume).toBeCloseTo(0.3);
    expect(audioAt(1).volume).toBeCloseTo(1);
  });

  test('items that start while muted start silent', async () => {
    const queue = setup();
    setMuted(queue, true);
    await queueAudio(queue, '/a.mp3');
    await flush();
    expect(audioAt(0).volume).toBe(0);
    await setGlobalVolume(queue, 0.5);
    expect(audioAt(0).volume).toBe(0);
    setMuted(queue, false);
    expect(audioAt(0).volume).toBeCloseTo(0.5);
  });

  test('setChannelMuted mutes one channel and lasts across items', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3', 0);
    await queueAudio(queue, '/b.mp3', 0);
    await queueAudio(queue, '/c.mp3', 1);
    await flush();
    setChannelMuted(queue, 0, true);
    expect(isChannelMuted(queue, 0)).toBe(true);
    expect(isChannelMuted(queue, 1)).toBe(false);
    expect(audioAt(0).volume).toBe(0);
    expect(audioAt(2).volume).toBeCloseTo(1);
    audioAt(0).finish();
    await flush();
    expect(audioAt(1).volume).toBe(0);
    setChannelMuted(queue, 0, false);
    expect(audioAt(1).volume).toBeCloseTo(1);
  });

  test('a channel can be muted before it is used; unknown channels report unmuted', () => {
    const queue = setup();
    expect(isChannelMuted(queue, 5)).toBe(false);
    expect(isChannelMuted(queue)).toBe(false);
    setChannelMuted(queue, 5, true);
    expect(isChannelMuted(queue, 5)).toBe(true);
    expect(() => setChannelMuted(queue, -1, true)).toThrow(RangeError);
  });

  test('ducking and fades still apply after unmuting', async () => {
    const queue = setup();
    setVolumeDucking(queue, { duckingVolume: 0.2, priorityChannel: 1, priorityVolume: 1 });
    await queueAudio(queue, '/music.mp3', 0);
    await queueAudio(queue, '/voice.mp3', 1);
    await flush();
    await advance(400);
    setMuted(queue, true);
    setMuted(queue, false);
    expect(audioAt(0).volume).toBeCloseTo(0.2);
  });

  test('destroyAllChannels unmutes', async () => {
    const queue = setup();
    setMuted(queue, true);
    await destroyAllChannels(queue);
    expect(isMuted(queue)).toBe(false);
  });
});

describe('debug log', () => {
  const debugLines = (debug: jest.Mock): string[] =>
    (debug.mock.calls as unknown[][]).map((call) => String(call[0]));

  test('debug: true logs every event but progress, with channel and payload', async () => {
    const debug = jest.fn();
    const queue = setup({ debug: true, logger: { debug, error: jest.fn(), warn: jest.fn() } });
    await queueAudio(queue, '/a.mp3', 1);
    await flush();
    audioAt(0).tick(1);
    audioAt(0).finish();
    await flush();
    const lines = debugLines(debug);
    expect(lines).toContain('audioq [channel 1] queuechange');
    expect(lines).toContain('audioq [channel 1] start');
    expect(lines).toContain('audioq [channel 1] complete');
    expect(lines.some((line) => line.includes('progress'))).toBe(false);
    const complete = (debug.mock.calls as unknown[][]).find(
      (call) => call[0] === 'audioq [channel 1] complete'
    );
    expect(complete?.[1]).toMatchObject({ fileName: 'a.mp3', reason: 'ended' });
  });

  test('is off by default, and can be switched on later', async () => {
    const debug = jest.fn();
    const queue = setup({ logger: { debug, error: jest.fn(), warn: jest.fn() } });
    expect(getQueueConfig(queue).debug).toBe(false);
    await queueAudio(queue, '/a.mp3');
    expect(debug).not.toHaveBeenCalled();
    setQueueConfig(queue, { debug: true });
    await queueAudio(queue, '/b.mp3');
    expect(debugLines(debug)).toContain('audioq [channel 0] queuechange');
  });

  test('loggers without debug, and no logger, are fine', async () => {
    await expect(
      queueAudio(setup({ debug: true, logger: { error: jest.fn(), warn: jest.fn() } }), '/a.mp3')
    ).resolves.toBeDefined();
    await expect(queueAudio(setup({ debug: true, logger: null }), '/a.mp3')).resolves.toBeDefined();
  });

  test('a debug logger that throws on an event does not stop the operation part-way', async () => {
    const error = jest.fn();
    const debug = (message: unknown, payload: unknown): void => {
      if (String(message).endsWith('complete')) JSON.stringify(payload); // throws on the cycle
    };
    const queue = setup({ debug: true, logger: { debug, error, warn: jest.fn() } });
    const metadata: Record<string, unknown> = { title: 'A' };
    metadata['self'] = metadata;
    await queueAudio(queue, '/a.mp3', 0, { metadata });
    await queueAudio(queue, '/b.mp3');
    await flush();
    await stopCurrentAudioInChannel(queue);
    await flush();
    expect(audioAt(0).paused).toBe(true);
    expect(names(queue)).toEqual(['b.mp3']);
    expect(getCurrentAudioInfo(queue)?.isPlaying).toBe(true);
    expect(error).toHaveBeenCalledWith('audioq: error in event listener', expect.any(TypeError));
  });

  test('a debug logger that throws on a log line is reported, and playback state stays right', async () => {
    const error = jest.fn();
    const debug = (message: unknown): void => {
      if (String(message).includes('not audioq')) throw new Error('logger is down');
    };
    const queue = setup({ debug: true, logger: { debug, error, warn: jest.fn() } });
    await playing(queue, '/a.mp3');
    audioAt(0).externalPause();
    expect(isChannelPaused(queue)).toBe(true);
    expect(error).toHaveBeenCalledWith('audioq: error in the debug logger', expect.any(Error));
  });
});

describe('play and pause in quick succession', () => {
  test('pausing right after queueing leaves the channel paused and resumable', async () => {
    const queue = setup();
    // Like a browser: pause() aborts the play() just requested; its 'play' event still fires.
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    void queueAudio(queue, '/a.mp3');
    void pauseChannel(queue);
    await flush();
    expect(audioAt(0).paused).toBe(true);
    expect(isChannelPaused(queue)).toBe(true);
    FakeAudio.defaultPlayBehavior = 'resolve';
    await resumeChannel(queue);
    expect(audioAt(0).playCalls).toBe(2);
  });

  test('skipping and pausing in one go leaves the next item paused', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    void stopCurrentAudioInChannel(queue);
    void pauseChannel(queue);
    await flush();
    expect(getQueueSnapshot(queue)?.items[0]?.fileName).toBe('b.mp3');
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a resume followed at once by a pause reports one resume and one pause', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    await flush();
    await pauseChannel(queue);
    const element = audioAt(0);
    // Like a browser: play() is aborted by pause(); both events are queued, 'play' first.
    element.playBehavior = 'resolve-silently';
    element.pause = function (this: FakeAudio): void {
      this.pauseCalls++;
      if (this.paused) return;
      this.paused = true;
      void Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => this.fire('pause'));
    };
    const resumed = jest.fn();
    const paused = jest.fn();
    onAudioResume(queue, 0, resumed);
    onAudioPause(queue, 0, paused);
    void resumeChannel(queue);
    void pauseChannel(queue);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
    expect({ pauses: paused.mock.calls.length, resumes: resumed.mock.calls.length }).toEqual({
      pauses: 1,
      resumes: 1
    });
  });

  /** Records the channel's pause and resume events in order. */
  const pauseAndResumeEvents = (queue: AudioQueue): string[] => {
    const events: string[] = [];
    onAudioPause(queue, 0, () => events.push('pause'));
    onAudioResume(queue, 0, () => events.push('resume'));
    return events;
  };

  test('a pause followed at once by a resume reports one pause and one resume', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    const events = pauseAndResumeEvents(queue);
    // Like a browser: the element's `pause` event arrives after the resume that followed it.
    void pauseChannel(queue);
    void resumeChannel(queue);
    await flush();
    expect(events).toEqual(['pause', 'resume']);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('a pause followed at once by resumeWithFade still fades in', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    void pauseChannel(queue);
    void resumeWithFade(queue, undefined, 0, 1000);
    await advance(300);
    expect(audioAt(0).paused).toBe(false);
    expect(audioAt(0).volume).toBeLessThan(0.9); // 300 ms into a 1000 ms fade-in
  });

  // Browsers fire `pause` a task after pause(), so it can also arrive after an awaited pause and
  // the resume that follows it. The fake fires it sooner; the late one is fired by hand.
  test('a pause event that arrives after an awaited pause and a resume is not an OS pause', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    const events = pauseAndResumeEvents(queue);
    await pauseChannel(queue);
    const resumed = resumeChannel(queue);
    expect(audioAt(0).paused).toBe(false);
    audioAt(0).fire('pause');
    await flush();
    await resumed;
    expect(isChannelPaused(queue)).toBe(false);
    expect(events).toEqual(['pause', 'resume']);
  });

  test('a pause event that arrives after resumeWithFade does not cut the fade-in short', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    void resumeWithFade(queue, FadeType.Linear, 0, 2000);
    audioAt(0).fire('pause');
    await advance(300);
    expect(isChannelPaused(queue)).toBe(false);
    expect(audioAt(0).volume).toBeLessThan(0.5);
  });
});

describe('a pause from the browser or OS during a pause fade', () => {
  test('after an OS pause during a pause fade and a resume, the next item plays', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    void pauseWithFade(queue, undefined, 0, 800);
    await advance(100);
    audioAt(0).externalPause(); // headphones unplugged mid-fade
    await advance(1000);
    await resumeChannel(queue);
    await flush();
    audioAt(0).finish();
    await flush();
    expect(getQueueSnapshot(queue)?.items[0]?.fileName).toBe('b.mp3');
    expect(isChannelPaused(queue)).toBe(false);
  });
});

describe('pauseWhenHidden keeps explicit pauses', () => {
  test('a user pause after a skip while hidden is kept when the page shows again', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    setPageHidden(true);
    await stopCurrentAudioInChannel(queue); // lock-screen "next"
    await flush();
    await pauseChannel(queue); // lock-screen "pause"
    setPageHidden(false);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a pause still fading out when the page hides stays paused when it shows', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await queueAudio(queue, '/a.mp3');
    await flush();
    void pauseWithFade(queue, undefined, 0, 800);
    await advance(100);
    setPageHidden(true);
    await advance(1000);
    setPageHidden(false);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a channel paused while the page is hidden stays paused when it shows', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await queueAudio(queue, '/a.mp3');
    await flush();
    setPageHidden(true);
    await flush();
    await pauseChannel(queue); // a sleep timer, or the lock-screen pause button
    setPageHidden(false);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a pause with a fade while the page is hidden stays paused when it shows', async () => {
    const queue = setup({ pauseWhenHidden: true });
    await queueAudio(queue, '/a.mp3');
    await flush();
    setPageHidden(true);
    await flush();
    await pauseWithFade(queue);
    setPageHidden(false);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
  });
});

describe('a rejected queueAudio call changes nothing', () => {
  test('an interrupt call rejected for invalid cues does not stop the current item', async () => {
    const queue = setup();
    const music = await queueAudio(queue, '/music.mp3');
    await flush();
    await expect(
      queueAudio(queue, '/voice.mp3', 0, { cues: [{ startMs: -1 }], interrupt: true })
    ).rejects.toThrow(RangeError);
    expect(await Promise.race([music.finished, Promise.resolve('playing')])).toBe('playing');
  });

  test('a call rejected for invalid options does not drop a waiting item', async () => {
    const queue = setup({ defaultMaxQueueSize: 2, dropOldestWhenFull: true });
    await queueAudio(queue, '/music.mp3');
    await queueAudio(queue, '/next.mp3');
    await expect(queueAudio(queue, '/x.mp3', 0, { endAt: -5 })).rejects.toThrow(RangeError);
    expect(getQueueLength(queue)).toBe(2);
  });

  test('a dedupe call rejected because the queue is full does not swallow its retry', async () => {
    const queue = setup({ defaultMaxQueueSize: 1 });
    await queueAudio(queue, '/a.mp3');
    await expect(queueAudio(queue, '/b.mp3', 0, { dedupeMs: 1000 })).rejects.toThrow(
      'Queue size limit exceeded'
    );
    await stopCurrentAudioInChannel(queue);
    const retry = await queueAudio(queue, '/b.mp3', 0, { dedupeMs: 1000 });
    expect(await Promise.race([retry.finished, Promise.resolve('queued')])).toBe('queued');
  });
});

describe('autoplay unlock', () => {
  test('no gesture listeners remain after an error listener skips a blocked item', async () => {
    const queue = setup();
    FakeAudio.defaultPlayBehavior = 'not-allowed';
    const add = jest.spyOn(document, 'addEventListener');
    const remove = jest.spyOn(document, 'removeEventListener');
    onAudioError(queue, 0, () => void stopCurrentAudioInChannel(queue));
    await queueAudio(queue, '/a.mp3');
    await flush();
    expect(getQueueLength(queue)).toBe(0);
    const count = (mock: jest.SpyInstance): number =>
      mock.mock.calls.filter(([type]) => type === 'pointerup').length;
    expect(count(add) - count(remove)).toBe(0);
    add.mockRestore();
    remove.mockRestore();
  });
});

describe('history size', () => {
  test('setting historySize to 0 turns history off', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    await stopCurrentAudioInChannel(queue);
    expect(getHistory(queue)).toHaveLength(1);
    setQueueConfig(queue, { historySize: 0 });
    expect(getHistory(queue)).toHaveLength(0);
  });

  test('lowering historySize keeps the most recent entries', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await stopCurrentAudioInChannel(queue);
    await flush();
    await stopCurrentAudioInChannel(queue);
    expect(getHistory(queue).map((entry) => entry.fileName)).toEqual(['a.mp3', 'b.mp3']);
    setQueueConfig(queue, { historySize: 1 });
    expect(getHistory(queue).map((entry) => entry.fileName)).toEqual(['b.mp3']);
  });
});

describe('a resume that does not start', () => {
  /** A queue whose only item played and was paused, with a short `loadTimeoutMs`. */
  const pausedQueue = async (config: Partial<QueueConfig> = {}): Promise<AudioQueue> => {
    const queue = setup({ loadTimeoutMs: 1000, ...config });
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    await flush();
    return queue;
  };

  test('a refused play() puts the channel back to paused, and resuming works again', async () => {
    const debug = jest.fn();
    const queue = setup({ debug: true, logger: { debug, error: jest.fn(), warn: jest.fn() } });
    await queueAudio(queue, '/a.mp3');
    await flush();
    await pauseChannel(queue);
    const paused = jest.fn();
    onAudioPause(queue, 0, paused);
    audioAt(0).playBehavior = 'abort';
    await resumeChannel(queue);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
    expect(paused).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith(
      'audioq [channel 0] play() of a.mp3 was refused: AbortError Interrupted by pause()'
    );
    expect(debug).toHaveBeenCalledWith(
      'audioq [channel 0] a.mp3 did not resume; the channel is paused'
    );
    audioAt(0).playBehavior = 'resolve';
    await resumeChannel(queue);
    await flush();
    expect(isChannelPaused(queue)).toBe(false);
    expect(audioAt(0).paused).toBe(false);
  });

  test('a play() that never settles puts the channel back to paused after loadTimeoutMs', async () => {
    const queue = await pausedQueue();
    dropPlays(audioAt(0));
    void resumeChannel(queue);
    await advance(990);
    expect(isChannelPaused(queue)).toBe(false);
    await advance(20);
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a resume still waiting for data after loadTimeoutMs is paused, reported and kept', async () => {
    const queue = await pausedQueue();
    const paused = jest.fn();
    const errors = jest.fn();
    onAudioPause(queue, 0, paused);
    onAudioError(queue, 0, errors);
    const element = audioAt(0);
    element.playBehavior = 'hang'; // like a browser waiting for data: not paused, play() pending
    void resumeChannel(queue);
    await advance(990);
    expect({ channel: isChannelPaused(queue), element: element.paused }).toEqual({
      channel: false,
      element: false
    });
    await advance(20);
    // The element is paused as well, so it cannot start later on a channel that reports paused.
    expect({ channel: isChannelPaused(queue), element: element.paused }).toEqual({
      channel: true,
      element: true
    });
    expect(paused).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
    expect(getQueueLength(queue)).toBe(1);
    element.playBehavior = 'resolve';
    await resumeChannel(queue);
    await flush();
    expect(getCurrentAudioInfo(queue)?.isPlaying).toBe(true);
  });

  test('on iOS, a resume whose reload gets no data reports paused at the same position', async () => {
    setUserAgent(IPHONE_UA, 5);
    const queue = setup({ loadTimeoutMs: 1000 });
    await playing(queue, '/a.mp3');
    audioAt(0).tick(4);
    await pauseChannel(queue);
    audioAt(0).playBehavior = 'hang';
    void resumeChannel(queue);
    await advance(1100);
    expect(audioAt(0).loadCalls).toBe(1); // the resume did reload the element
    expect(isChannelPaused(queue)).toBe(true);
    expect(getCurrentAudioInfo(queue)).toEqual(
      expect.objectContaining({ currentTime: 4000, isPaused: true, isPlaying: false })
    );
    audioAt(0).playBehavior = 'resolve';
    await resumeChannel(queue);
    await flush();
    expect(audioAt(0).currentTime).toBe(4);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('a slow resume that starts before loadTimeoutMs is never paused again', async () => {
    const queue = await pausedQueue();
    const paused = jest.fn();
    onAudioPause(queue, 0, paused);
    audioAt(0).playBehavior = 'hang';
    void resumeChannel(queue);
    await advance(900);
    audioAt(0).startPlaying();
    await advance(5000);
    expect(paused).not.toHaveBeenCalled();
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('a resume that starts normally is left alone', async () => {
    const queue = await pausedQueue();
    await resumeChannel(queue);
    await advance(2000);
    expect(isChannelPaused(queue)).toBe(false);
    expect(audioAt(0).paused).toBe(false);
  });

  test('a resumeWithFade that never starts reports the channel paused after loadTimeoutMs', async () => {
    const queue = await pausedQueue();
    dropPlays(audioAt(0));
    void resumeWithFade(queue);
    await advance(990);
    expect(isChannelPaused(queue)).toBe(false);
    await advance(20);
    expect(isChannelPaused(queue)).toBe(true);
    expect(audioAt(0).paused).toBe(true);
  });

  test('a resumeWithFade whose play() is refused does not leave the volume stuck', async () => {
    const queue = setup();
    await playing(queue, '/a.mp3');
    void pauseWithFade(queue, undefined, 0, 200);
    await advance(300);
    expect(isChannelPaused(queue)).toBe(true);
    audioAt(0).playBehavior = 'abort';
    void resumeWithFade(queue, undefined, 0, 200);
    await advance(300);
    expect(isChannelPaused(queue)).toBe(true);
    audioAt(0).playBehavior = 'resolve';
    await resumeChannel(queue);
    await flush();
    expect(audioAt(0).volume).toBe(1);
  });

  test('a resume refused for lack of a user gesture reports paused, and a resume restarts it', async () => {
    const queue = await pausedQueue();
    const paused = jest.fn();
    const errors = jest.fn();
    onAudioPause(queue, 0, paused);
    onAudioError(queue, 0, errors);
    const element = audioAt(0);
    element.playBehavior = 'not-allowed';
    await resumeChannel(queue);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
    expect(paused).toHaveBeenCalledTimes(1);
    expect(callArg(errors)).toMatchObject({ errorType: AudioErrorType.AutoplayBlocked });
    await advance(5000); // well past loadTimeoutMs: nothing else is reported
    expect(paused).toHaveBeenCalledTimes(1);
    await resumeChannel(queue); // refused again: each refused resume is reported
    await flush();
    expect({ errors: errors.mock.calls.length, pauses: paused.mock.calls.length }).toEqual({
      errors: 2,
      pauses: 2
    });
    element.playBehavior = 'hang'; // and a later resume that never starts still times out
    void resumeChannel(queue);
    await advance(1100);
    expect(paused).toHaveBeenCalledTimes(3);
    element.playBehavior = 'resolve';
    // Like the lock-screen play button: no tap on the page, so no gesture listener runs.
    await resumeChannel(queue);
    await flush();
    expect(element.paused).toBe(false);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('a resume tries an item that is waiting for a user gesture again', async () => {
    FakeAudio.defaultPlayBehavior = 'not-allowed';
    const queue = setup();
    await queueAudio(queue, '/a.mp3', 0);
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    expect(getAllChannelsPauseState(queue)).toEqual([false, false]); // waiting, not paused
    FakeAudio.defaultPlayBehavior = 'resolve';
    await resumeChannel(queue, 0);
    await resumeWithFade(queue, undefined, 1);
    await flush();
    expect(getCurrentAudioInfo(queue, 0)?.isPlaying).toBe(true);
    expect(getCurrentAudioInfo(queue, 1)?.isPlaying).toBe(true);
  });

  test('a pause ends the wait, and the next resume gets the full loadTimeoutMs', async () => {
    const queue = await pausedQueue();
    const paused = jest.fn();
    onAudioPause(queue, 0, paused);
    dropPlays(audioAt(0));
    void resumeChannel(queue);
    await advance(800);
    await pauseChannel(queue);
    expect(paused).toHaveBeenCalledTimes(1);
    void resumeChannel(queue);
    await advance(800); // 1600 ms after the first resume, 800 after the second
    expect(isChannelPaused(queue)).toBe(false);
    await advance(300);
    expect(isChannelPaused(queue)).toBe(true);
    expect(paused).toHaveBeenCalledTimes(2);
  });

  test('a stalled resume and the resume after it report pause and resume once each', async () => {
    const queue = setup({ loadTimeoutMs: 1000 });
    await playing(queue, '/a.mp3');
    const events: string[] = [];
    onAudioPause(queue, 0, () => events.push('pause'));
    onAudioResume(queue, 0, () => events.push('resume'));
    await pauseChannel(queue);
    dropPlays(audioAt(0));
    void resumeChannel(queue);
    await advance(1100);
    restorePlays(audioAt(0));
    await resumeChannel(queue);
    await advance(2000);
    expect(events).toEqual(['pause', 'resume', 'pause', 'resume']);
  });

  test('a resume that stalls while a pause fades out pauses once and resumes at full volume', async () => {
    const queue = await pausedQueue();
    const paused = jest.fn();
    onAudioPause(queue, 0, paused);
    dropPlays(audioAt(0));
    void resumeChannel(queue);
    await advance(900);
    void pauseWithFade(queue, undefined, 0, 400);
    await advance(1000);
    expect(paused).toHaveBeenCalledTimes(1);
    expect(isChannelPaused(queue)).toBe(true);
    restorePlays(audioAt(0));
    await resumeChannel(queue);
    await flush();
    expect(audioAt(0).volume).toBe(1);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('a late AbortError from an earlier play() does not pause a resume that works', async () => {
    const queue = await pausedQueue();
    const element = audioAt(0);
    let rejectFirst: (error: Error) => void = () => undefined;
    element.play = function (this: FakeAudio): Promise<void> {
      this.playCalls++;
      return new Promise<void>((_resolve, reject) => (rejectFirst = reject));
    };
    void resumeChannel(queue); // pending
    await flush();
    await pauseChannel(queue);
    restorePlays(element);
    void resumeChannel(queue); // works
    const abort = new Error('Interrupted by pause()');
    abort.name = 'AbortError';
    rejectFirst(abort); // the first play() is rejected only now
    await flush();
    expect(isChannelPaused(queue)).toBe(false);
    expect(element.paused).toBe(false);
  });

  test('a resume during a gap waits for the gap and is not taken for a stalled one', async () => {
    const queue = setup({ loadTimeoutMs: 1000 });
    setChannelGap(queue, 0, 3000);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish(); // the gap starts
    await flush();
    await pauseChannel(queue);
    const paused = jest.fn();
    onAudioPause(queue, 0, paused);
    await resumeChannel(queue);
    await advance(2000);
    expect(audioAt(1).playCalls).toBe(0);
    expect(paused).not.toHaveBeenCalled();
    await advance(1100);
    expect(audioAt(1).playCalls).toBe(1);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('with pauseWhenHidden, hiding the page pauses a stalled resume once; showing it resumes', async () => {
    const queue = await pausedQueue({ pauseWhenHidden: true });
    const events: string[] = [];
    onAudioPause(queue, 0, () => events.push('pause'));
    onAudioResume(queue, 0, () => events.push('resume'));
    dropPlays(audioAt(0));
    void resumeChannel(queue);
    await advance(500);
    setPageHidden(true);
    await advance(2000); // past loadTimeoutMs: no second pause
    restorePlays(audioAt(0));
    setPageHidden(false);
    await flush();
    expect(events).toEqual(['resume', 'pause', 'resume']);
    expect(audioAt(0).paused).toBe(false);
    setQueueConfig(queue, { pauseWhenHidden: false });
  });
});

describe('a resume dropped while the page is hidden', () => {
  /**
   * A queue whose only item played and was paused; the page is then hidden and the element drops
   * its play() calls. `restorePlays` makes the element play again.
   */
  const hiddenAndDropping = async (config: Partial<QueueConfig> = {}): Promise<AudioQueue> => {
    const queue = setup(config);
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    await flush();
    setPageHidden(true);
    dropPlays(audioAt(0));
    return queue;
  };

  /** Counts the visibilitychange listeners on document (added minus removed). */
  const trackVisibilityListeners = (): (() => number) => {
    const live: Set<unknown> = new Set();
    const add = document.addEventListener.bind(document);
    const remove = document.removeEventListener.bind(document);
    jest
      .spyOn(document, 'addEventListener')
      .mockImplementation((type: string, handler: unknown, options?: unknown) => {
        if (type === 'visibilitychange') live.add(handler);
        add(type, handler as EventListener, options as AddEventListenerOptions);
      });
    jest
      .spyOn(document, 'removeEventListener')
      .mockImplementation((type: string, handler: unknown, options?: unknown) => {
        if (type === 'visibilitychange') live.delete(handler);
        remove(type, handler as EventListener, options as EventListenerOptions);
      });
    return () => live.size;
  };

  test('is played again once the page is visible', async () => {
    const debug = jest.fn();
    const queue = await hiddenAndDropping({
      debug: true,
      logger: { debug, error: jest.fn(), warn: jest.fn() }
    });
    const element = audioAt(0);
    void resumeChannel(queue);
    await flush();
    restorePlays(element);
    setPageHidden(false);
    await flush();
    expect(element.playCalls).toBe(3); // the first play, the resume, the retry
    expect(element.paused).toBe(false);
    expect(isChannelPaused(queue)).toBe(false);
    expect(debug).toHaveBeenCalledWith(
      'audioq [channel 0] a.mp3 did not resume while hidden; playing it again'
    );
  });

  test('a retry that fails too still reports the channel paused after loadTimeoutMs', async () => {
    const queue = await hiddenAndDropping({ loadTimeoutMs: 1000 });
    void resumeChannel(queue);
    await advance(500);
    setPageHidden(false);
    await flush();
    expect(audioAt(0).playCalls).toBe(3); // the first play, the resume, the retry
    await advance(990);
    expect(isChannelPaused(queue)).toBe(false);
    await advance(20);
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a resume that played while hidden is not played again', async () => {
    const queue = await hiddenAndDropping();
    restorePlays(audioAt(0));
    await resumeChannel(queue);
    await flush();
    setPageHidden(false);
    await flush();
    expect(audioAt(0).playCalls).toBe(2);
  });

  test('is played again when the page stayed hidden longer than loadTimeoutMs', async () => {
    const queue = await hiddenAndDropping({ loadTimeoutMs: 1000 });
    const events: string[] = [];
    onAudioPause(queue, 0, () => events.push('pause'));
    onAudioResume(queue, 0, () => events.push('resume'));
    const element = audioAt(0);
    void resumeChannel(queue);
    await advance(1100); // still hidden: the channel reports paused in the meantime
    expect(isChannelPaused(queue)).toBe(true);
    restorePlays(element);
    setPageHidden(false);
    await flush();
    expect(element.playCalls).toBe(3); // the first play, the resume, the retry
    expect(isChannelPaused(queue)).toBe(false);
    expect(events).toEqual(['resume', 'pause', 'resume']);
  });

  test('is played again when the dropped play() was rejected instead', async () => {
    const queue = await hiddenAndDropping();
    const element = audioAt(0);
    restorePlays(element);
    element.playBehavior = 'abort';
    void resumeChannel(queue);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
    element.playBehavior = 'resolve';
    setPageHidden(false);
    await flush();
    expect(element.playCalls).toBe(3);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('is played again when the browser paused the element in the meantime', async () => {
    const queue = await hiddenAndDropping();
    const element = audioAt(0);
    restorePlays(element);
    element.playBehavior = 'hang'; // not paused, play() pending
    void resumeChannel(queue);
    await flush();
    element.externalPause(); // the OS takes it back
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
    element.playBehavior = 'resolve';
    setPageHidden(false);
    await flush();
    expect(element.playCalls).toBe(3);
    expect(isChannelPaused(queue)).toBe(false);
  });

  test('is played again with loadTimeoutMs 0', async () => {
    const queue = await hiddenAndDropping({ loadTimeoutMs: 0 });
    const element = audioAt(0);
    void resumeChannel(queue);
    await flush();
    restorePlays(element);
    setPageHidden(false);
    await flush();
    expect(element.playCalls).toBe(3);
    expect(element.paused).toBe(false);
  });

  test('a dropped resumeWithFade is played again once the page is visible', async () => {
    const queue = await hiddenAndDropping();
    const element = audioAt(0);
    void resumeWithFade(queue);
    await flush();
    restorePlays(element);
    setPageHidden(false);
    await flush();
    expect(element.playCalls).toBe(3);
    expect(element.paused).toBe(false);
  });

  test('a retry refused for lack of a user gesture leaves the channel paused and resumable', async () => {
    const queue = await hiddenAndDropping();
    const element = audioAt(0);
    void resumeChannel(queue);
    await flush();
    restorePlays(element);
    element.playBehavior = 'not-allowed';
    setPageHidden(false);
    await flush();
    expect(isChannelPaused(queue)).toBe(true);
    element.playBehavior = 'resolve';
    await resumeChannel(queue);
    await flush();
    expect(element.paused).toBe(false);
  });

  describe('of an item that had not started yet', () => {
    /** A queue whose only item was paused while loading; then as `hiddenAndDropping`. */
    const hiddenBeforeStarting = async (): Promise<{
      outcome: () => string;
      queue: AudioQueue;
    }> => {
      const queue = setup({ loadTimeoutMs: 1000 });
      let outcome = 'queued';
      FakeAudio.defaultPlayBehavior = 'hang'; // still loading
      const handle = await queueAudio(queue, '/a.mp3');
      void handle.finished.then((result) => (outcome = result));
      await flush();
      await pauseChannel(queue);
      FakeAudio.defaultPlayBehavior = 'resolve';
      setPageHidden(true);
      dropPlays(audioAt(0));
      return { outcome: () => outcome, queue };
    };

    test('is played again once the page is visible, and is not discarded', async () => {
      const { outcome, queue } = await hiddenBeforeStarting();
      const element = audioAt(0);
      void resumeChannel(queue);
      await advance(500);
      restorePlays(element);
      const callsBefore = element.playCalls;
      setPageHidden(false);
      await advance(600); // 1100 ms after the resume
      expect({ outcome: outcome(), retried: element.playCalls - callsBefore }).toEqual({
        outcome: 'queued',
        retried: 1
      });
      expect(getCurrentAudioInfo(queue)?.isPlaying).toBe(true);
    });

    test('is kept, paused, while the page stays hidden longer than loadTimeoutMs', async () => {
      const { outcome, queue } = await hiddenBeforeStarting();
      const errors = jest.fn();
      onAudioError(queue, 0, errors);
      void resumeChannel(queue);
      await advance(1100);
      expect({ outcome: outcome(), paused: isChannelPaused(queue) }).toEqual({
        outcome: 'queued',
        paused: true
      });
      expect(errors).not.toHaveBeenCalled();
      restorePlays(audioAt(0));
      setPageHidden(false);
      await flush();
      expect(getCurrentAudioInfo(queue)?.isPlaying).toBe(true);
    });

    test('still times out when the retry does not start either', async () => {
      const { outcome, queue } = await hiddenBeforeStarting();
      void resumeChannel(queue);
      await advance(500);
      setPageHidden(false); // the retry is dropped too
      await advance(1100);
      expect(outcome()).toBe('error');
    });
  });

  test('showing the page during a repeat gap does not start the item early', async () => {
    const debug = jest.fn();
    const queue = setup({ debug: true, logger: { debug, error: jest.fn(), warn: jest.fn() } });
    setRepeatMode(queue, 0, 'one');
    setChannelGap(queue, 0, 5000);
    await playing(queue, '/a.mp3');
    await pauseChannel(queue);
    setPageHidden(true);
    await resumeChannel(queue); // works: the element plays
    await flush();
    const element = audioAt(0);
    expect(element.paused).toBe(false);
    element.finish(); // played to the end while hidden; the gap starts
    await flush();
    const callsBefore = element.playCalls;
    setPageHidden(false); // 0 ms into the gap
    await flush();
    expect({
      playCallsDuringGap: element.playCalls - callsBefore,
      saidItDidNotResume: debug.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('did not resume while hidden')
      )
    }).toEqual({ playCallsDuringGap: 0, saidItDidNotResume: false });
  });

  test('a resume made during a gap is not owed a retry: the next item waits out the gap', async () => {
    const queue = setup();
    setChannelGap(queue, 0, 3000);
    await playing(queue, '/a.mp3', '/b.mp3');
    audioAt(0).finish(); // the gap starts
    await flush();
    await pauseChannel(queue);
    setPageHidden(true);
    await resumeChannel(queue); // nothing is played yet, so nothing can be dropped
    setPageHidden(false);
    await advance(1000);
    expect(audioAt(1).playCalls).toBe(0);
    await advance(2100);
    expect(audioAt(1).playCalls).toBe(1);
  });

  test('pause and resume cycles while hidden leave one listener and one retry', async () => {
    const listeners = trackVisibilityListeners();
    const queue = setup();
    await playing(queue, '/a.mp3');
    const before = listeners();
    setPageHidden(true);
    const element = audioAt(0);
    for (let i = 0; i < 5; i++) {
      await pauseChannel(queue);
      await resumeChannel(queue);
      await flush();
    }
    await pauseChannel(queue);
    dropPlays(element);
    void resumeChannel(queue); // the one that is dropped
    await flush();
    const listening = listeners() - before;
    const callsBefore = element.playCalls;
    setPageHidden(false);
    await flush();
    expect({ listening, retries: element.playCalls - callsBefore }).toEqual({
      listening: 1,
      retries: 1
    });
    expect(listeners() - before).toBe(0);
  });

  test.each(['stop', 'finish', 'destroy'] as const)(
    'no listener is left once the item is gone (%s)',
    async (end) => {
      const listeners = trackVisibilityListeners();
      const before = listeners();
      const queue = await hiddenAndDropping();
      void resumeChannel(queue);
      await flush();
      expect(listeners() - before).toBe(1);
      if (end === 'stop') await stopCurrentAudioInChannel(queue);
      else if (end === 'finish') audioAt(0).finish();
      else await destroyAllChannels(queue);
      await flush();
      expect(listeners() - before).toBe(0);
    }
  );

  test('a channel the app paused in the meantime is not started when the page shows', async () => {
    const queue = await hiddenAndDropping();
    void resumeChannel(queue);
    await flush();
    await pauseChannel(queue);
    restorePlays(audioAt(0));
    const calls = audioAt(0).playCalls;
    setPageHidden(false);
    await flush();
    expect(audioAt(0).playCalls).toBe(calls);
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('a channel the app pauses once its resume timed out, or is fading out, is not started either', async () => {
    const queue = await hiddenAndDropping({ loadTimeoutMs: 1000 });
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    await pauseChannel(queue, 1);
    dropPlays(audioAt(1));
    void resumeChannel(queue, 0);
    void resumeChannel(queue, 1);
    await advance(1100); // both report paused again
    await pauseChannel(queue, 1); // the app agrees: channel 1 stays paused
    void resumeChannel(queue, 0); // dropped again
    await flush();
    void pauseWithFade(queue, undefined, 0, 400);
    restorePlays(audioAt(0));
    restorePlays(audioAt(1));
    const calls = [audioAt(0).playCalls, audioAt(1).playCalls];
    setPageHidden(false); // channel 0 is 0 ms into its pause fade
    await advance(500);
    expect([audioAt(0).playCalls, audioAt(1).playCalls]).toEqual(calls);
    expect(getAllChannelsPauseState(queue)).toEqual([true, true]);
  });

  test('destroying the queue leaves no timer that acts and no listener', async () => {
    const listeners = trackVisibilityListeners();
    const before = listeners();
    const queue = await hiddenAndDropping({ loadTimeoutMs: 1000 });
    const paused = jest.fn();
    void resumeChannel(queue);
    await flush();
    await destroyAllChannels(queue);
    onAudioPause(queue, 0, paused);
    setPageHidden(false);
    await advance(3000);
    expect(paused).not.toHaveBeenCalled();
    expect(listeners() - before).toBe(0);
    expect(audioAt(0).playCalls).toBe(2);
  });

  test('two channels resumed together are retried independently', async () => {
    const queue = setup({ loadTimeoutMs: 1000 });
    await queueAudio(queue, '/a.mp3', 0);
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    await pauseChannel(queue, 0);
    await pauseChannel(queue, 1);
    setPageHidden(true);
    dropPlays(audioAt(1));
    void Promise.all([resumeChannel(queue, 0), resumeChannel(queue, 1)]);
    await advance(500);
    restorePlays(audioAt(1));
    setPageHidden(false);
    await flush();
    expect([audioAt(0).playCalls, audioAt(1).playCalls]).toEqual([2, 3]);
    expect(getAllChannelsPauseState(queue)).toEqual([false, false]);
  });
});
