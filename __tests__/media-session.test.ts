import {
  createAudioQueue,
  destroyAllChannels,
  getCurrentAudioInfo,
  getQueueLength,
  isChannelPaused,
  pauseChannel,
  queueAudio,
  resumeChannel,
  setQueueConfig,
  stopCurrentAudioInChannel
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { getDefaultAudioQueue } from '../src/default-queue';
import { connectMediaSession } from '../src/media-session';
import {
  FakeAudio,
  advance,
  audioAt,
  dropPlays,
  flush,
  installFakeAudio,
  restorePlays,
  setPageHidden
} from './helpers/fake-audio';

class FakeMediaMetadata {
  constructor(readonly init: MediaMetadataInit) {}
}

interface FakeSession {
  handlers: Map<string, ((details: Record<string, unknown>) => void) | null>;
  metadata: FakeMediaMetadata | null;
  playbackState: string;
  positions: Record<string, number>[];
  setActionHandler: jest.Mock;
  setPositionState: jest.Mock;
}

const installSession = (unsupported: string[] = []): FakeSession => {
  const session: FakeSession = {
    handlers: new Map(),
    metadata: null,
    playbackState: 'none',
    positions: [],
    setActionHandler: jest.fn(
      (action: string, handler: ((details: Record<string, unknown>) => void) | null) => {
        if (unsupported.includes(action)) throw new TypeError(`${action} is not supported`);
        session.handlers.set(action, handler);
      }
    ),
    setPositionState: jest.fn((state: Record<string, number>) => session.positions.push(state))
  };
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
  (globalThis as { MediaMetadata?: unknown }).MediaMetadata = FakeMediaMetadata;
  return session;
};

const action = (session: FakeSession, name: string, details: Record<string, unknown> = {}): void =>
  session.handlers.get(name)?.({ action: name, ...details });

let queue: AudioQueue;

beforeEach(() => {
  jest.useFakeTimers();
  installFakeAudio();
  queue = createAudioQueue({ logger: null });
});

afterEach(() => {
  jest.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  delete (navigator as { mediaSession?: unknown }).mediaSession;
  delete (globalThis as { MediaMetadata?: unknown }).MediaMetadata;
});

describe('connectMediaSession', () => {
  test('shows metadata and playing state when an item starts', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/ep42.mp3', 0, {
      metadata: { album: 'Season 2', artist: 'My Podcast', title: 'Episode 42' }
    });
    await flush();
    expect(session.metadata?.init).toEqual({
      album: 'Season 2',
      artist: 'My Podcast',
      artwork: [],
      title: 'Episode 42'
    });
    expect(session.playbackState).toBe('playing');
  });

  test('with debug on, each button press is logged before it acts', async () => {
    const session = installSession();
    const debug = jest.fn();
    setQueueConfig(queue, { debug: true, logger: { debug, error: jest.fn(), warn: jest.fn() } });
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3');
    await flush();
    action(session, 'pause');
    action(session, 'seekto', { seekTime: 6 });
    expect(debug).toHaveBeenCalledWith('audioq [channel 0] media session: pause');
    expect(debug).toHaveBeenCalledWith('audioq [channel 0] media session: seekto to 6 s');
    setQueueConfig(queue, { debug: false });
    debug.mockClear();
    action(session, 'play');
    expect(debug).not.toHaveBeenCalled();
  });

  test('falls back to the file name as the title', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/sfx/chime.mp3');
    await flush();
    expect(session.metadata?.init.title).toBe('chime.mp3');
  });

  test('seek, next, previous and stop control the connected channel', async () => {
    const session = installSession();
    connectMediaSession({ channel: 2, queue, seekOffsetMs: 5000 });
    await queueAudio(queue, '/a.mp3', 2);
    await queueAudio(queue, '/b.mp3', 2);
    await flush();
    action(session, 'pause');
    expect(isChannelPaused(queue, 2)).toBe(true);
    expect(session.playbackState).toBe('paused');
    action(session, 'play');
    await flush();
    expect(isChannelPaused(queue, 2)).toBe(false);
    action(session, 'seekto', { seekTime: 6 });
    expect(audioAt(0).currentTime).toBe(6);
    action(session, 'seekbackward');
    expect(audioAt(0).currentTime).toBe(1);
    action(session, 'seekforward', { seekOffset: 2 });
    expect(audioAt(0).currentTime).toBe(3);
    action(session, 'seekto', {});
    expect(audioAt(0).currentTime).toBe(3);
    action(session, 'previoustrack');
    expect(audioAt(0).currentTime).toBe(0);
    action(session, 'nexttrack');
    expect(getCurrentAudioInfo(queue, 2)?.fileName).toBe('b.mp3');
    action(session, 'stop');
    expect(getQueueLength(queue, 2)).toBe(0);
  });

  test('previous restarts a segment at its own start, and seeks stay inside it', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/episode.mp3', 0, { endAt: 40000, startAt: 30000 });
    await flush();
    audioAt(0).duration = 60;
    audioAt(0).tick(35);
    action(session, 'previoustrack');
    expect(audioAt(0).currentTime).toBe(30);
    action(session, 'seekto', { seekTime: 5 });
    expect(audioAt(0).currentTime).toBe(30);
    action(session, 'seekbackward');
    expect(audioAt(0).currentTime).toBe(30);
  });

  test('pause pauses every playing channel, and play resumes only those', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/voice.mp3', 0);
    await queueAudio(queue, '/music.mp3', 1);
    await queueAudio(queue, '/ambience.mp3', 2);
    await flush();
    await pauseChannel(queue, 2);
    action(session, 'pause');
    expect([0, 1, 2].map((channel) => isChannelPaused(queue, channel))).toEqual([true, true, true]);
    expect(session.playbackState).toBe('paused');
    action(session, 'play');
    await flush();
    expect([0, 1, 2].map((channel) => isChannelPaused(queue, channel))).toEqual([
      false,
      false,
      true
    ]);
    expect(session.playbackState).toBe('playing');
  });

  test('play resumes the connected channel when the controls paused nothing', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/voice.mp3', 0);
    await queueAudio(queue, '/music.mp3', 1);
    await flush();
    await pauseChannel(queue, 0);
    await pauseChannel(queue, 1);
    action(session, 'play');
    await flush();
    expect(isChannelPaused(queue, 0)).toBe(false);
    expect(isChannelPaused(queue, 1)).toBe(true);
  });

  test('play leaves alone a channel the app resumed and paused again', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/voice.mp3', 0);
    await queueAudio(queue, '/music.mp3', 1);
    await flush();
    action(session, 'pause');
    await resumeChannel(queue, 1);
    await pauseChannel(queue, 1);
    action(session, 'play');
    await flush();
    expect(isChannelPaused(queue, 0)).toBe(false);
    expect(isChannelPaused(queue, 1)).toBe(true);
  });

  test('play leaves alone a channel that moved on to another item', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/voice.mp3', 0);
    await queueAudio(queue, '/music-a.mp3', 1);
    await queueAudio(queue, '/music-b.mp3', 1);
    await flush();
    action(session, 'pause');
    await stopCurrentAudioInChannel(queue, 1);
    await flush();
    await pauseChannel(queue, 1);
    action(session, 'play');
    await flush();
    expect(getCurrentAudioInfo(queue, 1)?.fileName).toBe('music-b.mp3');
    expect(isChannelPaused(queue, 1)).toBe(true);
  });

  test('a channel whose lock-screen resume was dropped plays once the phone is unlocked', async () => {
    const session = installSession();
    setQueueConfig(queue, { loadTimeoutMs: 1000 });
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3', 0);
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    setPageHidden(true); // the phone is locked
    action(session, 'pause');
    await flush();
    dropPlays(audioAt(1)); // iOS drops the second channel's play()
    action(session, 'play');
    await advance(1100); // channel 0 plays on; the phone stays locked past loadTimeoutMs
    expect([isChannelPaused(queue, 0), isChannelPaused(queue, 1)]).toEqual([false, true]);
    restorePlays(audioAt(1));
    setPageHidden(false); // unlocked
    await flush();
    expect(audioAt(1).paused).toBe(false);
    action(session, 'pause');
    await flush();
    action(session, 'play');
    await flush();
    expect([isChannelPaused(queue, 0), isChannelPaused(queue, 1)]).toEqual([false, false]);
  });

  test('stop clears the connected channel and pauses the others until play', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/voice.mp3', 0);
    await queueAudio(queue, '/music.mp3', 1);
    await flush();
    action(session, 'stop');
    await flush();
    expect(getQueueLength(queue, 0)).toBe(0);
    expect(isChannelPaused(queue, 1)).toBe(true);
    expect(session.playbackState).toBe('paused');
    action(session, 'play');
    await flush();
    expect(isChannelPaused(queue, 1)).toBe(false);
    expect(session.playbackState).toBe('playing');
  });

  test('shows playing while any channel plays', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/voice.mp3', 0);
    await flush();
    await pauseChannel(queue, 0);
    expect(session.playbackState).toBe('paused');
    await queueAudio(queue, '/music.mp3', 1);
    await flush();
    expect(session.playbackState).toBe('playing');
    await pauseChannel(queue, 1);
    expect(session.playbackState).toBe('paused');
  });

  test('keeps following the connected channel after destroyAllChannels', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/one.mp3');
    await flush();
    await destroyAllChannels(queue);
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
    await queueAudio(queue, '/two.mp3', 0, { metadata: { title: 'Two' } });
    await flush();
    expect(session.metadata?.init.title).toBe('Two');
    expect(session.playbackState).toBe('playing');
  });

  test('while the connected channel is empty, shows the item of a channel that plays', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/beeps.wav', 0, { metadata: { title: 'Beeps' } });
    await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
    await flush();
    expect(session.metadata?.init.title).toBe('Beeps');
    audioAt(0).finish();
    await flush();
    expect(session.metadata?.init.title).toBe('Music');
    expect(session.playbackState).toBe('playing');
    audioAt(1).tick(5);
    expect(session.positions[session.positions.length - 1]).toMatchObject({ position: 5 });
    await queueAudio(queue, '/voice.mp3', 0, { metadata: { title: 'Voice' } });
    await flush();
    expect(session.metadata?.init.title).toBe('Voice');
  });

  test('puts the state right again when the browser changes it', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/music.mp3', 1);
    await flush();
    session.playbackState = 'paused'; // as iOS does when the sound it tracked ends
    audioAt(0).tick(2);
    expect(session.playbackState).toBe('playing');
  });

  test('reports position, and clears the session when the queue runs out', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3');
    await flush();
    audioAt(0).tick(4);
    expect(session.positions[session.positions.length - 1]).toEqual({
      duration: 10,
      playbackRate: 1,
      position: 4
    });
    audioAt(0).finish();
    await flush();
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
  });

  test('keeps the session while more items are queued', async () => {
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3');
    await queueAudio(queue, '/b.mp3');
    await flush();
    audioAt(0).finish();
    await flush();
    expect(session.metadata?.init.title).toBe('b.mp3');
  });

  test('ignores position errors', async () => {
    const session = installSession();
    session.setPositionState.mockImplementation(() => {
      throw new Error('InvalidStateError');
    });
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3');
    await flush();
    expect(() => audioAt(0).tick(1)).not.toThrow();
  });

  test('does not report a position while the duration is unknown (live streams)', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently';
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/live.mp3');
    audioAt(0).tick(5);
    expect(session.positions).toEqual([]);
  });

  test('shows an item that was already playing when connecting', async () => {
    await queueAudio(queue, '/a.mp3');
    await flush();
    await pauseChannel(queue);
    const session = installSession();
    connectMediaSession({ queue });
    expect(session.metadata?.init.title).toBe('a.mp3');
    expect(session.playbackState).toBe('paused');
  });

  test('disconnect removes handlers and listeners and clears the session', async () => {
    const session = installSession();
    const disconnect = connectMediaSession({ queue });
    disconnect();
    expect([...session.handlers.values()].every((handler) => handler === null)).toBe(true);
    await queueAudio(queue, '/a.mp3');
    await flush();
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
  });

  test('skips actions the browser does not support', async () => {
    const session = installSession(['seekto', 'stop']);
    expect(() => connectMediaSession({ queue })()).not.toThrow();
    expect(session.handlers.has('play')).toBe(true);
    expect(session.handlers.has('seekto')).toBe(false);
  });

  test('works without MediaMetadata (sets state only)', async () => {
    const session = installSession();
    delete (globalThis as { MediaMetadata?: unknown }).MediaMetadata;
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3');
    await flush();
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('playing');
  });

  test('uses the default queue when none is given', async () => {
    setQueueConfig(getDefaultAudioQueue(), { logger: null });
    const session = installSession();
    const disconnect = connectMediaSession();
    await queueAudio(getDefaultAudioQueue(), '/default.mp3');
    await flush();
    expect(session.metadata?.init.title).toBe('default.mp3');
    disconnect();
    await destroyAllChannels(getDefaultAudioQueue());
  });

  test('is a no-op without the Media Session API', () => {
    const disconnect = connectMediaSession({ queue });
    expect(typeof disconnect).toBe('function');
    expect(() => disconnect()).not.toThrow();
  });
});
