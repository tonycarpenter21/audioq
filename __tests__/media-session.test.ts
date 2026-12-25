import {
  createAudioQueue,
  destroyAllChannels,
  destroyChannel,
  getCurrentAudioInfo,
  getQueueLength,
  isChannelPaused,
  pauseChannel,
  pauseWithFade,
  queueAudio,
  resumeChannel,
  setChannelGap,
  setPlaybackRate,
  setQueueConfig,
  stopCurrentAudioInChannel
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { getDefaultAudioQueue } from '../src/default-queue';
import { connectMediaSession } from '../src/media-session';
import { FadeType } from '../src/types';
import {
  FakeAudio,
  advance,
  audioAt,
  callArg,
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
    // Called without a state, it takes the position off the controls: nothing is recorded.
    setPositionState: jest.fn((state?: Record<string, number>) => {
      if (state) session.positions.push(state);
    })
  };
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
  (globalThis as { MediaMetadata?: unknown }).MediaMetadata = FakeMediaMetadata;
  return session;
};

const action = (session: FakeSession, name: string, details: Record<string, unknown> = {}): void =>
  session.handlers.get(name)?.({ action: name, ...details });

/** Like browsers: an artwork address that is not a valid URL makes the constructor throw. */
class StrictMediaMetadata extends FakeMediaMetadata {
  constructor(init: MediaMetadataInit) {
    super(init);
    (init.artwork ?? []).forEach((image) => new URL(image.src, document.baseURI));
  }
}

const installStrictMetadata = (): void => {
  (globalThis as { MediaMetadata?: unknown }).MediaMetadata = StrictMediaMetadata;
};

/** The element playing the file with this name. */
const audioOf = (fileName: string): FakeAudio => {
  const audio = FakeAudio.instances.find((instance) => instance.src.endsWith(`/${fileName}`));
  if (!audio) throw new Error(`No FakeAudio for ${fileName}`);
  return audio;
};

const pausedStates = (channels: number[]): boolean[] =>
  channels.map((channel) => isChannelPaused(queue, channel));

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
    const pausedWhenLogged: boolean[] = [];
    debug.mockImplementation((message: string) => {
      if (message.includes('media session: pause')) pausedWhenLogged.push(isChannelPaused(queue));
    });
    action(session, 'pause');
    action(session, 'seekto', { seekTime: 6 });
    expect(debug).toHaveBeenCalledWith('audioq [channel 0] media session: pause');
    expect(debug).toHaveBeenCalledWith('audioq [channel 0] media session: seekto to 6 s');
    expect(pausedWhenLogged).toEqual([false]);
    expect(isChannelPaused(queue)).toBe(true);
    setQueueConfig(queue, { debug: false });
    debug.mockClear();
    action(session, 'play');
    expect(debug).not.toHaveBeenCalled();
  });

  test('shows a first item while it loads, before it starts', async () => {
    FakeAudio.defaultPlayBehavior = 'hang'; // still loading
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3', 0, { metadata: { title: 'A' } });
    await flush();
    expect(getCurrentAudioInfo(queue)?.isLoading).toBe(true);
    expect(session.metadata?.init.title).toBe('A');
    expect(session.playbackState).toBe('playing');
  });

  test('shows a first item that waits for a user gesture', async () => {
    FakeAudio.defaultPlayBehavior = 'not-allowed';
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3', 0, { metadata: { title: 'A' } });
    await flush();
    expect(session.metadata?.init.title).toBe('A');
    expect(session.playbackState).toBe('playing'); // it has an item and is not paused
  });

  test('shows an item when it starts, before it reports any progress', async () => {
    FakeAudio.defaultPlayBehavior = 'resolve-silently'; // the test fires the element's events
    const session = installSession();
    connectMediaSession({ queue });
    await queueAudio(queue, '/a.mp3');
    audioAt(0).fire('playing');
    expect(session.metadata?.init.title).toBe('a.mp3');
    expect(session.playbackState).toBe('playing');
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
    await queueAudio(queue, '/other-1.mp3', 0);
    await queueAudio(queue, '/other-2.mp3', 0);
    await queueAudio(queue, '/another.mp3', 1);
    await flush();
    audioOf('other-1.mp3').tick(4);
    audioOf('another.mp3').tick(4);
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
    expect([audioOf('other-1.mp3').currentTime, audioOf('another.mp3').currentTime]).toEqual([
      4, 4
    ]);
    action(session, 'nexttrack');
    expect(getCurrentAudioInfo(queue, 2)?.fileName).toBe('b.mp3');
    expect(getCurrentAudioInfo(queue, 0)?.fileName).toBe('other-1.mp3');
    action(session, 'stop');
    expect(getQueueLength(queue, 2)).toBe(0);
    expect([getQueueLength(queue, 0), getQueueLength(queue, 1)]).toEqual([2, 1]);
  });

  test('a skip button without a usable distance uses seekOffsetMs', async () => {
    const session = installSession();
    connectMediaSession({ queue, seekOffsetMs: 3000 });
    await queueAudio(queue, '/a.mp3');
    await flush();
    action(session, 'seekforward', { seekOffset: null });
    expect(audioAt(0).currentTime).toBe(3);
    action(session, 'seekto', { seekTime: null });
    expect(audioAt(0).currentTime).toBe(3);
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

  describe('play and pause across channels', () => {
    /** Voice on channel 0 (the connected one) and music on channel 1, both playing. */
    const voiceAndMusic = async (): Promise<FakeSession> => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/voice.mp3', 0, { metadata: { title: 'Voice' } });
      await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
      await flush();
      return session;
    };

    test('play resumes a channel whose earlier lock-screen resume never started', async () => {
      setQueueConfig(queue, { loadTimeoutMs: 1000 });
      const session = await voiceAndMusic();
      action(session, 'pause');
      await flush();
      dropPlays(audioAt(1)); // iOS drops the play() of the second channel
      action(session, 'play');
      await advance(1100); // past loadTimeoutMs: the music channel reports paused again
      expect(pausedStates([0, 1])).toEqual([false, true]);
      expect(session.playbackState).toBe('playing');
      restorePlays(audioAt(1));
      action(session, 'play'); // the user tries again from the lock screen
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, false]);
    });

    test('a pause between the two presses keeps that channel for the play button', async () => {
      setQueueConfig(queue, { loadTimeoutMs: 1000 });
      const session = await voiceAndMusic();
      action(session, 'pause');
      await flush();
      dropPlays(audioAt(1));
      action(session, 'play');
      await advance(1100);
      restorePlays(audioAt(1));
      action(session, 'pause');
      expect(pausedStates([0, 1])).toEqual([true, true]);
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, false]);
    });

    test('a resume that never starts shows "paused" once the channel reports paused', async () => {
      const session = installSession();
      setQueueConfig(queue, { loadTimeoutMs: 1000 });
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      action(session, 'pause');
      await flush();
      dropPlays(audioAt(0));
      action(session, 'play');
      await flush();
      expect(session.playbackState).toBe('playing'); // not paused: the resume may still start
      await advance(1100);
      expect(isChannelPaused(queue)).toBe(true);
      expect(session.playbackState).toBe('paused');
    });

    test('pause also pauses a channel whose resume has not started yet', async () => {
      const session = await voiceAndMusic();
      setPageHidden(true); // the phone is locked
      action(session, 'pause');
      await flush();
      dropPlays(audioAt(1));
      action(session, 'play'); // the voice restarts; the music's play() is dropped
      await flush();
      action(session, 'pause'); // the user pauses again
      await flush();
      restorePlays(audioAt(1));
      setPageHidden(false); // the user unlocks the phone
      await flush();
      expect(audioAt(1).paused).toBe(true);
      expect(session.playbackState).toBe('paused');
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, false]);
    });

    test('pause pauses a channel that is waiting out the gap between two items', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      setChannelGap(queue, 0, 2000);
      await queueAudio(queue, '/voice-1.mp3', 0);
      await queueAudio(queue, '/voice-2.mp3', 0);
      await queueAudio(queue, '/music.mp3', 1);
      await flush();
      audioOf('voice-1.mp3').finish(); // channel 0 waits 2 s before voice-2
      await flush();
      expect(session.playbackState).toBe('playing');
      action(session, 'pause');
      await advance(2500);
      expect(pausedStates([0, 1])).toEqual([true, true]);
      expect(audioOf('voice-2.mp3').paused).toBe(true);
      expect(session.playbackState).toBe('paused');
      action(session, 'play');
      await advance(2500);
      expect(audioOf('voice-2.mp3').paused).toBe(false);
      expect(pausedStates([0, 1])).toEqual([false, false]);
    });

    test('with pauseWhenHidden, a lock-screen pause keeps every channel paused on return', async () => {
      setQueueConfig(queue, { pauseWhenHidden: true });
      const session = await voiceAndMusic();
      setPageHidden(true); // both channels pause because the page is hidden
      action(session, 'play'); // lock screen: the connected channel plays on
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, true]);
      action(session, 'pause');
      await flush();
      setPageHidden(false);
      await flush();
      expect(pausedStates([0, 1])).toEqual([true, true]);
    });

    test('play resumes a channel the controls paused whose item failed meanwhile', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/voice.mp3', 0);
      await queueAudio(queue, '/stream-a.mp3', 1);
      await queueAudio(queue, '/stream-b.mp3', 1);
      await flush();
      action(session, 'pause');
      audioOf('stream-a.mp3').fail(2, 'network');
      await flush();
      expect(getCurrentAudioInfo(queue, 1)?.fileName).toBe('stream-b.mp3');
      expect(isChannelPaused(queue, 1)).toBe(true); // still paused, on the next item
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, false]);
    });

    test('a channel the app is pausing with a fade is paused at once and left paused by play', async () => {
      const session = await voiceAndMusic();
      void pauseWithFade(queue, FadeType.Gentle, 1, 2000); // the app's own pause button
      await advance(500);
      expect(isChannelPaused(queue, 1)).toBe(false); // still fading out
      action(session, 'pause');
      expect(pausedStates([0, 1])).toEqual([true, true]);
      action(session, 'play');
      await advance(3000);
      expect(pausedStates([0, 1])).toEqual([false, true]);
    });

    test('a channel the OS paused keeps its item and its play button', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
      await flush();
      audioAt(0).externalPause(); // headphones unplugged, an alarm, another app
      expect(isChannelPaused(queue, 1)).toBe(true);
      expect(session.playbackState).toBe('paused');
      expect(session.metadata?.init.title).toBe('Music');
      action(session, 'play');
      await flush();
      expect(isChannelPaused(queue, 1)).toBe(false);
      expect(session.playbackState).toBe('playing');
    });

    test('play resumes every channel the OS paused, but not one the app paused since', async () => {
      const session = await voiceAndMusic();
      await queueAudio(queue, '/ambience.mp3', 2);
      await flush();
      [0, 1, 2].forEach((index) => audioAt(index).externalPause()); // a phone call
      await pauseChannel(queue, 2); // the app's own pause button, during the call
      expect(session.playbackState).toBe('paused');
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1, 2])).toEqual([false, false, true]);
    });

    test('play leaves the connected channel paused when the app paused it', async () => {
      const session = await voiceAndMusic();
      await pauseChannel(queue, 0); // the app pauses the connected channel
      action(session, 'pause'); // the controls pause the music
      expect(session.metadata?.init.title).toBe('Voice');
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1])).toEqual([true, false]);
      expect(session.metadata?.init.title).toBe('Music');
    });

    test('a pause press keeps the channels the OS paused for the play button', async () => {
      const session = await voiceAndMusic();
      audioAt(1).externalPause();
      action(session, 'pause'); // pauses the voice; the music was paused already
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, false]);
    });

    test('stop after pause keeps the other channels for the play button', async () => {
      const session = await voiceAndMusic();
      action(session, 'pause'); // both paused by the controls
      action(session, 'stop');
      await flush();
      expect(getQueueLength(queue, 0)).toBe(0);
      expect(isChannelPaused(queue, 1)).toBe(true);
      expect(session.playbackState).toBe('paused');
      expect(session.metadata?.init.title).toBe('Music');
      action(session, 'play');
      await flush();
      expect(isChannelPaused(queue, 1)).toBe(false);
    });

    test('stop leaves a channel the app paused for the app to resume', async () => {
      const session = await voiceAndMusic();
      await pauseChannel(queue, 1);
      action(session, 'stop');
      expect(session.playbackState).toBe('none');
      expect(session.metadata).toBeNull();
      action(session, 'play');
      await flush();
      expect(isChannelPaused(queue, 1)).toBe(true);
    });

    test('destroying a channel the controls paused forgets it', async () => {
      const session = await voiceAndMusic();
      action(session, 'pause');
      await destroyChannel(queue, 1);
      expect(session.playbackState).toBe('paused');
      await queueAudio(queue, '/other.mp3', 1);
      await flush();
      await pauseChannel(queue, 1); // the app's pause
      action(session, 'play');
      await flush();
      expect(pausedStates([0, 1])).toEqual([false, true]);
    });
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
    expect(session.playbackState).toBe('paused'); // at once: play is offered for the music
    expect(session.metadata?.init.title).toBe('music.mp3');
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

  describe('what is shown', () => {
    test('stays "playing" while the only channel loads its next item', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await queueAudio(queue, '/b.mp3');
      await flush();
      audioOf('b.mp3').playBehavior = 'hang'; // b.mp3 takes a while to load
      audioOf('a.mp3').finish();
      await flush();
      expect(getCurrentAudioInfo(queue)).toMatchObject({ fileName: 'b.mp3', isPaused: false });
      expect(session.playbackState).toBe('playing');
      expect(session.metadata?.init.title).toBe('b.mp3');
    });

    test('stays "playing" during the gap between two items', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      setChannelGap(queue, 0, 2000);
      await queueAudio(queue, '/a.mp3');
      await queueAudio(queue, '/b.mp3');
      await flush();
      audioOf('a.mp3').finish();
      await advance(1000);
      expect(isChannelPaused(queue)).toBe(false);
      expect(session.playbackState).toBe('playing');
    });

    test('while the connected channel is paused, shows a channel that plays', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/voice.mp3', 0, { metadata: { title: 'Voice' } });
      await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
      await flush();
      audioAt(0).tick(3);
      expect(session.metadata?.init.title).toBe('Voice');
      await pauseChannel(queue, 0); // the app pauses the connected channel; the music plays on
      audioAt(1).tick(6);
      expect(session.metadata?.init.title).toBe('Music');
      expect(session.playbackState).toBe('playing');
      expect(session.positions[session.positions.length - 1]).toMatchObject({ position: 6 });
      await pauseChannel(queue, 1); // nothing plays: back to the connected channel's paused item
      expect(session.metadata?.init.title).toBe('Voice');
      expect(session.playbackState).toBe('paused');
      expect(session.positions[session.positions.length - 1]).toMatchObject({ position: 3 });
    });

    test('of several playing channels, shows the lowest-numbered one', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/high.mp3', 5);
      await queueAudio(queue, '/low.mp3', 2);
      await flush();
      expect(session.metadata?.init.title).toBe('low.mp3');
    });

    test('shows nothing while the connected channel is empty and the app paused the others', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
      await flush();
      await pauseChannel(queue, 1); // the app's own pause: not for the play button
      expect(session.playbackState).toBe('none');
      expect(session.metadata).toBeNull();
      action(session, 'play');
      await flush();
      expect(isChannelPaused(queue, 1)).toBe(true);
    });

    test('follows channels allowed by a later maxChannels change', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      setQueueConfig(queue, { maxChannels: 100 });
      await queueAudio(queue, '/music.mp3', 80, { metadata: { title: 'Music' } });
      await flush();
      audioAt(0).tick(1);
      expect(session.playbackState).toBe('playing');
      expect(session.metadata?.init.title).toBe('Music');
      action(session, 'pause');
      expect(isChannelPaused(queue, 80)).toBe(true);
      action(session, 'play');
      await flush();
      expect(isChannelPaused(queue, 80)).toBe(false);
    });

    test('sets the title and artwork once per item, not on every event', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await queueAudio(queue, '/b.mp3');
      await flush();
      const shownForA = session.metadata;
      audioAt(0).tick(1);
      audioAt(0).tick(2);
      await pauseChannel(queue);
      expect(session.metadata).toBe(shownForA);
      await stopCurrentAudioInChannel(queue);
      await flush();
      expect(session.metadata).not.toBe(shownForA);
      expect(session.metadata?.init.title).toBe('b.mp3');
    });

    test('passes artwork on with the fields that are set, and no others', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/ep42.mp3', 0, {
        metadata: {
          artwork: [
            { sizes: '512x512', src: '/art/42.png', type: 'image/png' },
            { src: '/art/small.png' }
          ]
        }
      });
      await flush();
      expect(session.metadata?.init.artwork).toStrictEqual([
        { sizes: '512x512', src: '/art/42.png', type: 'image/png' },
        { src: '/art/small.png' }
      ]);
    });

    test('an item whose artwork address the browser rejects is shown without artwork', async () => {
      const session = installSession();
      installStrictMetadata();
      connectMediaSession({ queue });
      await queueAudio(queue, '/one.mp3', 0, { metadata: { title: 'One' } });
      await queueAudio(queue, '/two.mp3', 0, {
        metadata: { artist: 'Band', artwork: [{ src: 'http://' }], title: 'Two' }
      });
      await flush();
      audioOf('one.mp3').finish();
      await flush();
      audioOf('two.mp3').tick(1);
      expect(session.metadata?.init).toEqual({
        album: '',
        artist: 'Band',
        artwork: [],
        title: 'Two'
      });
    });

    test('connects while the current item has artwork the browser rejects', async () => {
      const session = installSession();
      installStrictMetadata();
      await queueAudio(queue, '/two.mp3', 0, { metadata: { artwork: [{ src: 'http://' }] } });
      await flush();
      const disconnect = connectMediaSession({ queue });
      expect(session.metadata?.init.title).toBe('two.mp3');
      expect(session.playbackState).toBe('playing');
      disconnect();
      expect([...session.handlers.values()].every((handler) => handler === null)).toBe(true);
    });

    test('shows the state without a title when the browser accepts no metadata at all', async () => {
      const session = installSession();
      (globalThis as { MediaMetadata?: unknown }).MediaMetadata = function (): never {
        throw new TypeError('Failed to construct MediaMetadata');
      };
      await queueAudio(queue, '/a.mp3');
      await queueAudio(queue, '/b.mp3', 1);
      await flush();
      expect(() => connectMediaSession({ queue })).not.toThrow();
      expect(session.metadata).toBeNull();
      expect(session.playbackState).toBe('playing');
      expect(() => action(session, 'stop')).not.toThrow(); // the other channel's item is shown
      expect(session.playbackState).toBe('paused');
    });

    test('destroying the shown channel moves the controls to another playing channel', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/voice.mp3', 0, { metadata: { title: 'Voice' } });
      await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
      await flush();
      await destroyChannel(queue, 0);
      expect(session.metadata?.init.title).toBe('Music');
      expect(session.playbackState).toBe('playing');
      await destroyChannel(queue, 1);
      expect(session.metadata).toBeNull();
      expect(session.playbackState).toBe('none');
    });

    test('pause, resume and complete are still followed after destroyAllChannels', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/one.mp3');
      await flush();
      await destroyAllChannels(queue);
      await queueAudio(queue, '/two.mp3', 1);
      await flush();
      await pauseChannel(queue, 1);
      expect(session.playbackState).toBe('none'); // the app's pause, on another channel
      await resumeChannel(queue, 1);
      expect(session.playbackState).toBe('playing');
      action(session, 'pause');
      expect(session.playbackState).toBe('paused');
      await resumeChannel(queue, 1); // the app resumes: no longer a channel for the play button
      await pauseChannel(queue, 1);
      expect(session.playbackState).toBe('none');
      await resumeChannel(queue, 1);
      audioAt(1).finish();
      await flush();
      expect(session.playbackState).toBe('none');
      expect(session.metadata).toBeNull();
    });
  });

  describe('the position', () => {
    test('is never reported past the end of the item', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      audioAt(0).tick(10.4); // some browsers report a position slightly past the duration
      expect(session.positions[session.positions.length - 1]).toEqual({
        duration: 10,
        playbackRate: 1,
        position: 10
      });
    });

    test('carries the playback speed, and follows a change of it', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      audioAt(0).tick(2);
      setPlaybackRate(queue, 0, 1.5);
      expect(session.positions[session.positions.length - 1]).toEqual({
        duration: 10,
        playbackRate: 1.5,
        position: 2
      });
    });

    test('is skipped where the browser has no setPositionState', async () => {
      const session = installSession();
      delete (session as Partial<FakeSession>).setPositionState;
      const disconnect = connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      audioAt(0).tick(2);
      expect(session.playbackState).toBe('playing');
      expect(() => disconnect()).not.toThrow();
    });

    test('of another channel’s item does not stay on a live stream', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/jingle.mp3', 0, { metadata: { title: 'Jingle' } });
      await queueAudio(queue, '/radio', 1, { metadata: { title: 'Radio' } });
      await flush();
      audioAt(1).duration = Infinity; // a live stream has no length
      audioAt(0).tick(9);
      audioAt(0).finish(); // the connected channel is empty: the radio is shown
      await flush();
      audioAt(1).tick(30);
      expect(session.metadata?.init.title).toBe('Radio');
      // Called without a state, setPositionState takes the position off the controls.
      expect(session.setPositionState.mock.lastCall).toEqual([]);
      const calls = session.setPositionState.mock.calls.length;
      audioAt(1).tick(31);
      expect(session.setPositionState.mock.calls.length).toBe(calls); // cleared once, not per event
    });

    test('is taken off when the queue runs out', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      audioAt(0).tick(4);
      expect(callArg(session.setPositionState, -1)).toMatchObject({ position: 4 });
      audioAt(0).finish();
      await flush();
      expect(session.setPositionState.mock.lastCall).toEqual([]);
    });

    test('is taken off on disconnect, with the title and the state', async () => {
      const session = installSession();
      const disconnect = connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      audioAt(0).tick(4);
      expect(session.metadata?.init.title).toBe('a.mp3');
      disconnect();
      expect(session.metadata).toBeNull();
      expect(session.playbackState).toBe('none');
      expect(session.setPositionState.mock.lastCall).toEqual([]);
    });

    test('left by something else is taken off when connecting with nothing to show', () => {
      const session = installSession();
      connectMediaSession({ queue });
      expect(session.setPositionState.mock.calls).toEqual([[]]);
    });
  });

  describe('one connection per page', () => {
    test('disconnecting an earlier connection leaves a later connection working', async () => {
      const session = installSession();
      const disconnectFirst = connectMediaSession({ channel: 0, queue });
      await queueAudio(queue, '/music.mp3', 1, { metadata: { title: 'Music' } });
      await flush();
      connectMediaSession({ channel: 1, queue }); // the next screen's player connects
      disconnectFirst(); // then the previous screen's player disconnects
      audioAt(0).tick(2);
      expect(session.playbackState).toBe('playing');
      expect(session.metadata?.init.title).toBe('Music');
      expect(typeof session.handlers.get('pause')).toBe('function');
    });

    test('a disconnect function called a second time does not tear down a later connection', async () => {
      const session = installSession();
      const disconnect = connectMediaSession({ queue });
      disconnect();
      connectMediaSession({ queue });
      await queueAudio(queue, '/a.mp3');
      await flush();
      disconnect();
      audioAt(0).tick(1);
      expect(session.metadata?.init.title).toBe('a.mp3');
      expect(typeof session.handlers.get('pause')).toBe('function');
    });

    test('connecting again replaces the earlier connection: its channel is no longer the connected one', async () => {
      const session = installSession();
      connectMediaSession({ channel: 0, queue });
      connectMediaSession({ channel: 1, queue });
      await queueAudio(queue, '/voice.mp3', 0);
      await queueAudio(queue, '/music-a.mp3', 1);
      await queueAudio(queue, '/music-b.mp3', 1);
      await flush();
      expect(session.metadata?.init.title).toBe('music-a.mp3');
      action(session, 'nexttrack');
      await flush();
      expect(getCurrentAudioInfo(queue, 0)?.fileName).toBe('voice.mp3');
      expect(getCurrentAudioInfo(queue, 1)?.fileName).toBe('music-b.mp3');
    });

    test('of two connected queues, the later one drives the controls and the earlier is not followed', async () => {
      const session = installSession();
      const effects = createAudioQueue({ logger: null });
      connectMediaSession({ queue });
      connectMediaSession({ queue: effects });
      await queueAudio(queue, '/music.mp3', 0, { metadata: { title: 'Music' } });
      await flush();
      expect(session.metadata).toBeNull();
      expect(session.playbackState).toBe('none');
      await queueAudio(effects, '/beep.mp3', 0, { metadata: { title: 'Beep' } });
      await flush();
      expect(session.metadata?.init.title).toBe('Beep');
      action(session, 'pause');
      expect([isChannelPaused(queue), isChannelPaused(effects)]).toEqual([false, true]);
      audioAt(0).tick(5); // an event of the earlier queue changes nothing
      expect(session.metadata?.init.title).toBe('Beep');
      expect(session.playbackState).toBe('paused');
    });

    test('rejects a channel number outside the queue and keeps the live connection', async () => {
      const session = installSession();
      connectMediaSession({ queue });
      for (const channel of [99, -1, 1.5]) {
        expect(() => connectMediaSession({ channel, queue })).toThrow(RangeError);
      }
      await queueAudio(queue, '/a.mp3');
      await flush();
      expect(session.metadata?.init.title).toBe('a.mp3');
      expect(typeof session.handlers.get('pause')).toBe('function');
    });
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
    await queueAudio(queue, '/a.mp3');
    await flush();
    expect(session.metadata?.init.title).toBe('a.mp3');
    expect(session.playbackState).toBe('playing');
    expect(session.handlers.size).toBe(8);
    disconnect();
    expect([...session.handlers.values()].every((handler) => handler === null)).toBe(true);
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    audioAt(0).tick(3);
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
    session.setActionHandler.mockClear();
    session.setPositionState.mockClear();
    disconnect(); // a second call has nothing left to do
    expect(session.setActionHandler).not.toHaveBeenCalled();
    expect(session.setPositionState).not.toHaveBeenCalled();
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
