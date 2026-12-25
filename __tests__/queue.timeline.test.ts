/**
 * @fileoverview Features driven by the playback position: segments (endAt), segment loops, cues
 * and crossfades. FakeAudio's media clock advances currentTime with fake time while playing.
 */
import {
  createAudioQueue,
  getCrossfade,
  getCurrentAudioInfo,
  getQueueLength,
  getQueueSnapshot,
  isChannelPaused,
  offAudioCue,
  onAudioComplete,
  onAudioCue,
  onAudioError,
  pauseChannel,
  pauseWithFade,
  queueAudio,
  resumeChannel,
  seekTo,
  setChannelMuted,
  setCrossfade,
  setMuted,
  setChannelWebAudio,
  setRepeatMode,
  setQueueConfig,
  stopAllAudio,
  stopAllAudioInChannel
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import type { AudioCueInfo, QueueConfig } from '../src/types';
import {
  DESKTOP_UA,
  FakeAudio,
  IPHONE_UA,
  advance,
  audioAt,
  callArg,
  flush,
  installFakeAudio,
  installFakeAudioContext,
  removeAudioContext,
  setUserAgent
} from './helpers/fake-audio';

const setup = (config: Partial<QueueConfig> = {}): AudioQueue =>
  createAudioQueue({ logger: null, ...config });

const names = (queue: AudioQueue, channel = 0): string[] =>
  getQueueSnapshot(queue, channel)?.items.map((item) => item.fileName) ?? [];

beforeEach(() => {
  jest.useFakeTimers();
  installFakeAudio();
  FakeAudio.mediaClock = true;
  removeAudioContext();
  setUserAgent(DESKTOP_UA);
});

afterEach(() => jest.useRealTimers());

describe('segments (endAt)', () => {
  test('playback stops at endAt with timer precision and the next item plays', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    const item = await queueAudio(queue, '/sprite.mp3', 0, { endAt: 1300, startAt: 1000 });
    await queueAudio(queue, '/next.mp3');
    await flush();
    expect(audioAt(0).currentTime).toBe(1);
    await advance(280, 10);
    expect(complete).not.toHaveBeenCalled();
    await advance(30, 10);
    expect(callArg(complete)).toMatchObject({ fileName: 'sprite.mp3', reason: 'ended' });
    await expect(item.finished).resolves.toBe('ended');
    expect(audioAt(1).playCalls).toBe(1);
  });

  test('endAt respects the playback rate', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/a.mp3', 0, { endAt: 400, playbackRate: 2 });
    await flush();
    await advance(190, 10);
    expect(complete).not.toHaveBeenCalled();
    await advance(20, 10);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  test('a startAt seek the browser ignored is retried once, with a warning', async () => {
    const warn = jest.fn();
    const queue = setup({ logger: { error: jest.fn(), warn } });
    FakeAudio.ignoredSeeks = 2; // the seek before play() and the one on loadedmetadata
    await queueAudio(queue, '/sprite.mp3', 0, { endAt: 1300, startAt: 1000 });
    await flush();
    expect(audioAt(0).currentTime).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(callArg(warn))).toMatch(
      /sprite\.mp3 did not start at 1000 ms: no HTTP Range support/
    );
  });

  test('a startAt seek that worked logs nothing', async () => {
    const warn = jest.fn();
    const queue = setup({ logger: { error: jest.fn(), warn } });
    await queueAudio(queue, '/sprite.mp3', 0, { endAt: 1300, startAt: 1000 });
    await flush();
    expect(audioAt(0).currentTime).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  test('pausing freezes the segment; resuming finishes it', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/a.mp3', 0, { endAt: 300 });
    await flush();
    await advance(100, 10);
    await pauseChannel(queue);
    await advance(2000, 100);
    expect(complete).not.toHaveBeenCalled();
    await resumeChannel(queue);
    audioAt(0).startPlaying();
    await advance(220, 10);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  test('a looping segment jumps back to its start instead of ending', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/loop.mp3', 0, { endAt: 1500, loop: true, startAt: 1000 });
    await flush();
    expect(audioAt(0).loop).toBe(false);
    await advance(520, 10);
    expect(complete).not.toHaveBeenCalled();
    expect(audioAt(0).currentTime).toBeGreaterThanOrEqual(1);
    expect(audioAt(0).currentTime).toBeLessThan(1.1);
  });

  test('repeat "one" replays the segment from its start', async () => {
    const queue = setup();
    setRepeatMode(queue, 0, 'one');
    await queueAudio(queue, '/a.mp3', 0, { endAt: 2300, startAt: 2000 });
    await flush();
    await advance(320, 10);
    expect(audioAt(0).playCalls).toBe(2);
    expect(audioAt(0).currentTime).toBeCloseTo(2, 1);
  });

  test('repeat "all" keeps the segment on the copy', async () => {
    const queue = setup();
    setRepeatMode(queue, 0, 'all');
    await queueAudio(queue, '/a.mp3', 0, { endAt: 500, startAt: 200 });
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(320, 10);
    expect(names(queue)).toEqual(['b.mp3', 'a.mp3']);
    audioAt(1).finish();
    await flush();
    const copies = FakeAudio.instances.filter((audio) => audio.src.endsWith('/a.mp3'));
    expect(copies).toHaveLength(1);
    expect(copies[0]?.currentTime).toBeCloseTo(0.2, 1);
  });

  test('seeks stay inside a segment, and progress runs from its start to its end', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/sprite.mp3', 0, { endAt: 1500, startAt: 1000 });
    await flush();
    audioAt(0).duration = 60;
    await advance(250, 10); // half of the 500 ms segment
    // currentTime and duration are positions in the file; progress is through the segment.
    expect(getCurrentAudioInfo(queue)).toMatchObject({ currentTime: 1250, duration: 60000 });
    expect(getCurrentAudioInfo(queue)?.progress).toBeCloseTo(0.5);
    seekTo(queue, 0, 0);
    expect(audioAt(0).currentTime).toBe(1);
    expect(getCurrentAudioInfo(queue)?.progress).toBe(0);
    // Past the end lands on the end, which finishes the segment like the end of a file does.
    seekTo(queue, 0, 30000);
    expect(callArg(complete)).toMatchObject({ reason: 'ended' });
    expect(getQueueLength(queue)).toBe(0);
  });

  test('playedMs of a segment is its own length, and each repeat reports its own', async () => {
    const queue = setup();
    const played: number[] = [];
    onAudioComplete(queue, 0, (info) => played.push(info.playedMs));
    setRepeatMode(queue, 0, 'one');
    await queueAudio(queue, '/sprite.mp3', 0, { endAt: 2300, startAt: 2000 });
    await flush();
    await advance(650, 10);
    expect(played).toHaveLength(2);
    expect(played[0]).toBeCloseTo(300, 0);
    expect(played[1]).toBeCloseTo(300, 0);
  });

  test('items without endAt still end normally', async () => {
    const queue = setup();
    await queueAudio(queue, '/a.mp3');
    await flush();
    await advance(500, 50);
    expect(getQueueLength(queue)).toBe(1);
  });

  test.each([
    [{ endAt: 100, startAt: 100 }],
    [{ endAt: 50, startAt: 100 }],
    [{ endAt: NaN }],
    [{ endAt: Infinity }]
  ])('rejects an invalid segment %p', async (options) => {
    await expect(queueAudio(setup(), '/a.mp3', 0, options)).rejects.toThrow(RangeError);
  });
});

describe('cues', () => {
  const collect = (queue: AudioQueue): AudioCueInfo[] => {
    const seen: AudioCueInfo[] = [];
    onAudioCue(queue, 0, (info) => seen.push(info));
    return seen;
  };

  test('ranged cues fire on enter and exit, point cues once, all at the right time', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/talk.mp3', 0, {
      cues: [
        { endMs: 2000, startMs: 1000, text: 'Hello' },
        { data: { animation: 'wave' }, startMs: 1500 }
      ],
      metadata: { title: 'Talk' }
    });
    await flush();
    await advance(990, 10);
    expect(seen).toEqual([]);
    await advance(20, 10);
    expect(seen.map((s) => [s.cue.text, s.active])).toEqual([['Hello', true]]);
    expect(seen[0]).toMatchObject({ channelNumber: 0, fileName: 'talk.mp3', index: 0 });
    expect(seen[0]?.metadata).toEqual({ title: 'Talk' });
    await advance(500, 10);
    expect(seen[1]).toMatchObject({ active: true, index: 1 });
    expect(seen[1]?.cue.data).toEqual({ animation: 'wave' });
    await advance(500, 10);
    expect(seen.map((s) => [s.index, s.active])).toEqual([
      [0, true],
      [1, true],
      [0, false]
    ]);
  });

  test('cues are sorted by start time and keep your objects', async () => {
    const queue = setup();
    const seen = collect(queue);
    const late = { startMs: 300, text: 'late' };
    const early = { startMs: 100, text: 'early' };
    await queueAudio(queue, '/a.mp3', 0, { cues: [late, early] });
    await flush();
    await advance(400, 10);
    expect(seen.map((s) => s.cue)).toEqual([early, late]);
    expect(seen[1]?.cue).toBe(late);
  });

  test('a cue at 0 fires as playback starts', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/a.mp3', 0, { cues: [{ startMs: 0, text: 'start' }] });
    await flush();
    expect(seen).toHaveLength(1);
  });

  test('seeking back replays point cues; seeking into a range enters it', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/a.mp3', 0, {
      cues: [{ startMs: 200 }, { endMs: 5000, startMs: 4000 }]
    });
    await flush();
    await advance(300, 10);
    expect(seen).toHaveLength(1);
    seekTo(queue, 0, 0);
    await advance(300, 10);
    expect(seen).toHaveLength(2);
    seekTo(queue, 0, 4500);
    expect(seen[2]).toMatchObject({ active: true, index: 1 });
    seekTo(queue, 0, 6000);
    expect(seen[3]).toMatchObject({ active: false, index: 1 });
  });

  test('active cues are exited when the item stops', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/a.mp3', 0, { cues: [{ endMs: 5000, startMs: 0, text: 'x' }] });
    await flush();
    expect(seen.map((s) => s.active)).toEqual([true]);
    await stopAllAudioInChannel(queue);
    expect(seen.map((s) => s.active)).toEqual([true, false]);
  });

  test('cues update while paused when the user seeks', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/a.mp3', 0, { cues: [{ endMs: 3000, startMs: 2000 }] });
    await flush();
    await pauseChannel(queue);
    seekTo(queue, 0, 2500);
    expect(seen.map((s) => s.active)).toEqual([true]);
  });

  test('offAudioCue removes listeners; subscriptions validate the channel', async () => {
    const queue = setup();
    const listener = jest.fn();
    onAudioCue(queue, 0, listener);
    offAudioCue(queue, 0, listener);
    const other = jest.fn();
    onAudioCue(queue, 0, other);
    offAudioCue(queue);
    await queueAudio(queue, '/a.mp3', 0, { cues: [{ startMs: 0 }] });
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    expect(() => onAudioCue(queue, 99, jest.fn())).toThrow(RangeError);
  });

  test.each([
    [[{ startMs: -1 }]],
    [[{ startMs: NaN }]],
    [[{ endMs: 100, startMs: 100 }]],
    [[{ endMs: Infinity, startMs: 0 }]]
  ])('rejects invalid cues %p', async (cues) => {
    await expect(queueAudio(setup(), '/a.mp3', 0, { cues })).rejects.toThrow(RangeError);
  });

  test('point cues before startAt do not fire when playback starts at startAt', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/episode.mp3', 0, {
      cues: [
        { startMs: 1000, text: 'chapter 1' },
        { startMs: 2000, text: 'chapter 2' },
        { startMs: 5000, text: 'chapter 3' },
        { startMs: 9000, text: 'chapter 4' }
      ],
      startAt: 5000
    });
    await flush();
    expect(seen.map((info) => info.cue.text)).toEqual(['chapter 3']);
  });

  test('a looping segment fires the same cues on its first pass as on later passes', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/sprite.mp3', 0, {
      cues: [
        { startMs: 500, text: 'before the segment' },
        { startMs: 1200, text: 'inside' }
      ],
      endAt: 1500,
      loop: true,
      startAt: 1000
    });
    await flush();
    await advance(480, 10);
    const firstPass = seen.map((info) => info.cue.text);
    seen.length = 0;
    await advance(500, 10);
    expect(firstPass).toEqual(['inside']);
    expect(seen.map((info) => info.cue.text)).toEqual(['inside']);
  });

  test('seeking back exactly onto a point cue fires it, as seeking forward onto it does', async () => {
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/a.mp3', 0, { cues: [{ startMs: 2000, text: 'chapter' }] });
    await flush();
    seekTo(queue, 0, 2000); // forward, exactly onto the cue
    expect(seen).toHaveLength(1);
    seekTo(queue, 0, 5000);
    seekTo(queue, 0, 2000); // "previous chapter": back, exactly onto the cue
    await advance(300, 10);
    expect(seen).toHaveLength(2);
  });

  test('a point cue at 0 fires on every pass of a looping file', async () => {
    FakeAudio.mediaClock = false;
    const queue = setup();
    const seen = collect(queue);
    await queueAudio(queue, '/loop.mp3', 0, { cues: [{ startMs: 0, text: 'beat' }], loop: true });
    await flush();
    expect(seen).toHaveLength(1);
    audioAt(0).tick(9.9);
    // The browser starts the file over by itself (a seek to 0), then plays on.
    audioAt(0).currentTime = 0;
    audioAt(0).fire('seeked');
    audioAt(0).tick(0.2);
    expect(seen).toHaveLength(2);
  });

  test('no cue fires for an item after a cue listener stopped it', async () => {
    const queue = setup();
    const seen: [string | undefined, boolean][] = [];
    onAudioCue(queue, 0, (info) => {
      seen.push([info.cue.text, info.active]);
      if (info.cue.text === 'cut here') void stopAllAudioInChannel(queue);
    });
    await queueAudio(queue, '/a.mp3', 0, {
      cues: [
        { startMs: 1000, text: 'cut here' },
        { endMs: 2000, startMs: 1000, text: 'caption' }
      ]
    });
    await flush();
    await advance(1100, 10);
    // A caption shown for a stopped item would never be hidden again.
    expect(seen).toEqual([['cut here', true]]);
  });
});

describe('crossfade', () => {
  test('the next item starts early and fades in while the current one fades out', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    setCrossfade(queue, 0, 1000);
    expect(getCrossfade(queue, 0)).toBe(1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    const [a, b] = [audioAt(0), audioAt(1)];
    await advance(8990, 100);
    expect(b.playCalls).toBe(0);
    await advance(20, 10);
    expect(b.playCalls).toBe(1);
    expect(callArg(complete)).toMatchObject({ fileName: 'a.mp3', reason: 'ended' });
    expect(names(queue)).toEqual(['b.mp3']);
    await advance(500, 16);
    expect(a.volume).toBeGreaterThan(0.3);
    expect(a.volume).toBeLessThan(0.7);
    expect(b.volume).toBeGreaterThan(0.3);
    expect(b.volume).toBeLessThan(0.7);
    await advance(600, 16);
    expect(a.src).toBe('');
    expect(b.volume).toBeCloseTo(1);
  });

  test('muting during a crossfade silences the fading item at once', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    const [a, b] = [audioAt(0), audioAt(1)];
    await advance(9300, 100);
    expect(a.volume).toBeGreaterThan(0);
    setMuted(queue, true);
    expect(a.src).toBe('');
    expect(b.volume).toBe(0);
    await advance(800, 16);
    expect(b.volume).toBe(0);
    setMuted(queue, false);
    expect(b.volume).toBeCloseTo(1);
  });

  test('muting another channel leaves a crossfade alone', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(9300, 100);
    setChannelMuted(queue, 1, true);
    expect(audioAt(0).src).not.toBe('');
  });

  test('is limited to half of a short item', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 5000);
    await queueAudio(queue, '/short.mp3', 0, { endAt: 2000 });
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(990, 10);
    expect(audioAt(1).playCalls).toBe(0);
    await advance(20, 10);
    expect(audioAt(1).playCalls).toBe(1);
  });

  test('does not crossfade the last item, loops, or repeat-one', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/only.mp3');
    await flush();
    await advance(9500, 100);
    expect(getQueueLength(queue)).toBe(1);
    const looping = setup();
    setCrossfade(looping, 0, 1000);
    await queueAudio(looping, '/loop.mp3', 0, { loop: true });
    await queueAudio(looping, '/b.mp3');
    await flush();
    await advance(9500, 100);
    expect(getQueueLength(looping)).toBe(2);
    const one = setup();
    setCrossfade(one, 0, 1000);
    setRepeatMode(one, 0, 'one');
    await queueAudio(one, '/a.mp3');
    await queueAudio(one, '/b.mp3');
    await flush();
    await advance(9500, 100);
    expect(getQueueLength(one)).toBe(2);
  });

  test('with repeat "all" a single item crossfades into its own copy', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    setRepeatMode(queue, 0, 'all');
    await queueAudio(queue, '/a.mp3');
    await flush();
    await advance(9100, 100);
    expect(FakeAudio.instances).toHaveLength(2);
    expect(names(queue)).toEqual(['a.mp3']);
  });

  test('pausing during a crossfade cuts the outgoing item', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(9200, 100);
    await pauseChannel(queue);
    expect(audioAt(0).src).toBe('');
    expect(isChannelPaused(queue)).toBe(true);
  });

  test('stopping during a crossfade releases both items', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(9200, 100);
    await stopAllAudio(queue);
    expect(FakeAudio.instances.every((audio) => audio.src === '')).toBe(true);
  });

  test('an error on the outgoing item just releases it', async () => {
    const queue = setup();
    const errors = jest.fn();
    onAudioError(queue, 0, errors);
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(9200, 100);
    audioAt(0).fail(2);
    expect(errors).not.toHaveBeenCalled();
    expect(audioAt(0).src).toBe('');
    expect(getCurrentAudioInfo(queue)?.fileName).toBe('b.mp3');
  });

  test('a pause still fading out is not interrupted by a crossfade', async () => {
    const queue = setup();
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(8800, 100);
    void pauseWithFade(queue, undefined, 0, 2000);
    await advance(300, 50);
    expect(audioAt(1).playCalls).toBe(0);
  });

  test('validates the length', () => {
    const queue = setup();
    expect(getCrossfade(queue, 7)).toBe(0);
    expect(() => setCrossfade(queue, 0, -1)).toThrow(RangeError);
    expect(() => setCrossfade(queue, 0, Infinity)).toThrow(RangeError);
  });
});

describe('looping segments', () => {
  test('a looping segment whose endAt is past the end of the file keeps looping', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/sprite.mp3', 0, { endAt: 10050, loop: true, startAt: 9000 });
    await flush();
    audioAt(0).finish(); // the file is 10 s long: it ends before endAt
    await flush();
    expect(complete).not.toHaveBeenCalled();
    expect(getCurrentAudioInfo(queue, 0)?.fileName).toBe('sprite.mp3');
    expect(audioAt(0).currentTime).toBe(9);
    expect(audioAt(0).playCalls).toBe(2);
  });

  test('on iOS, a loop paused at its end and resumed does not recurse while the element reloads', async () => {
    setUserAgent(IPHONE_UA);
    FakeAudio.mediaClock = false;
    const queue = setup();
    await queueAudio(queue, '/engine.mp3', 0, { endAt: 4000, loop: true, startAt: 1000 });
    await flush();
    await pauseChannel(queue);
    audioAt(0).currentTime = 3.995; // iOS plays on for a few tens of ms after pause()
    void resumeChannel(queue); // reloads the element; the paused position is reported meanwhile
    // Anything that plans from the position before the reload finishes, such as a repeat setting.
    expect(() => setRepeatMode(queue, 0, 'off')).not.toThrow();
    await flush();
    // Reloaded, the element is back at the paused position, and the loop starts over from there.
    expect(audioAt(0).currentTime).toBeCloseTo(1, 1);
    expect(audioAt(0).paused).toBe(false);
  });

  test('a source that cannot seek does not recurse at the end of the loop', async () => {
    const queue = setup();
    await queueAudio(queue, '/loop.mp3', 0, { endAt: 1500, loop: true, startAt: 1000 });
    await flush();
    FakeAudio.ignoredSeeks = Infinity; // no HTTP Range support, or a stream
    await expect(advance(520, 10)).resolves.toBeUndefined();
    expect(getQueueLength(queue)).toBe(1);
  });

  test('playedMs counts every pass of a looping segment', async () => {
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/sprite.mp3', 0, { endAt: 2500, loop: true, startAt: 2000 });
    await flush();
    await advance(1250, 10); // two and a half passes of the 500 ms segment
    await stopAllAudioInChannel(queue);
    expect((callArg(complete) as { playedMs: number }).playedMs).toBeCloseTo(1250, 0);
  });

  test('on iOS, pausing and resuming (which reloads the element) does not add to playedMs', async () => {
    setUserAgent(IPHONE_UA);
    const queue = setup();
    const complete = jest.fn();
    onAudioComplete(queue, 0, complete);
    await queueAudio(queue, '/a.mp3', 0, { startAt: 3000 });
    await flush();
    await advance(1000, 10);
    await pauseChannel(queue);
    await resumeChannel(queue);
    await flush();
    expect(audioAt(0).loadCalls).toBe(1);
    expect(audioAt(0).currentTime).toBeCloseTo(4);
    await advance(500, 10);
    await stopAllAudioInChannel(queue);
    expect((callArg(complete) as { playedMs: number }).playedMs).toBeCloseTo(1500, 0);
  });
});

describe('crossfade on iOS', () => {
  beforeEach(() => {
    installFakeAudioContext();
    setUserAgent(IPHONE_UA);
  });

  test('without Web Audio the next item starts when the current one ends, with a note', async () => {
    const debug = jest.fn();
    const queue = setup({ debug: true, logger: { debug, error: jest.fn(), warn: jest.fn() } });
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(9500, 50);
    expect(names(queue)).toEqual(['a.mp3', 'b.mp3']);
    const notes = debug.mock.calls.filter(([line]) => String(line).includes('no crossfade'));
    expect(notes).toEqual([
      ['audioq [channel 0] no crossfade after a.mp3: iOS needs Web Audio to fade']
    ]);
    setQueueConfig(queue, { debug: false });
    audioAt(0).finish();
    await flush();
    expect(names(queue)).toEqual(['b.mp3']);
  });

  test("with setChannelWebAudio 'force' the items crossfade", async () => {
    const queue = setup();
    setChannelWebAudio(queue, 0, 'force');
    setCrossfade(queue, 0, 1000);
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    await advance(9500, 50);
    expect(names(queue)).toEqual(['b.mp3']);
  });
});
