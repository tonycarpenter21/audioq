/**
 * @fileoverview Lock-screen and media-notification controls (Media Session API). The operating
 * system shows one set of controls for all of a page's audio, so one connection per page drives
 * them: play and pause act on every channel, and the item shown is the connected channel's or,
 * while that channel is empty or paused, a playing channel's. A standalone function, so apps that
 * do not use it do not ship it.
 */

import type { AudioQueue } from './queue.js';
import {
  getAllChannelsInfo,
  getAllChannelsPauseState,
  getQueueConfig,
  isChannelPaused,
  pauseChannel,
  resumeChannel,
  seekBy,
  seekTo,
  stopAllAudioInChannel,
  stopCurrentAudioInChannel
} from './queue.js';
import { getDefaultAudioQueue } from './default-queue.js';
import { fadingOutChannels, interruptedChannels, onEveryChannel } from './engine.js';
import { keepAcrossReset } from './kept-listeners.js';
import { sharedValue } from './shared-state.js';
import type { AudioInfo, Unsubscribe } from './types.js';
import { assertChannelNumber } from './utils.js';

/** Options for {@link connectMediaSession}. */
export interface MediaSessionOptions {
  /**
   * The connected channel (defaults to 0): its item is shown while it plays, and seek, next,
   * previous and stop act on it.
   */
  channel?: number;
  /** Queue to connect (defaults to the queue behind the top-level functions). */
  queue?: AudioQueue;
  /** Skip distance for the seek-backward/forward buttons when the OS gives none (ms, default 10000). */
  seekOffsetMs?: number;
}

type Handler = (details: MediaSessionActionDetails) => void;

/** One connection of a queue to the browser's media session. */
interface Connection {
  /** The connected channel: shown first, and the one seek, next, previous and stop act on. */
  readonly channel: number;
  /**
   * Channels the controls paused and that have not resumed since, so play resumes those and leaves
   * alone the channels the app paused itself.
   */
  readonly pausedByControls: Set<number>;
  readonly queue: AudioQueue;
  readonly session: MediaSession;
}

/** A channel that has an item, as the controls see it. */
interface ChannelView {
  /** The channel's current item. */
  readonly info: AudioInfo;
  readonly number: number;
  /**
   * Whether the channel is paused. A channel that is not paused counts as playing, whatever its
   * element is doing: it may be loading, waiting out the gap between two items, or resuming.
   */
  readonly paused: boolean;
}

/**
 * The connection that drives the page's media session, shared by both builds (see shared-state.ts):
 * the browser has one media session per page, so connecting replaces the connection before it.
 */
const liveConnection = (): { disconnect: Unsubscribe | undefined } =>
  sharedValue('mediaSessionConnection', () => ({ disconnect: undefined }));

/** Every channel of a queue that has an item, by ascending channel number. */
const channelViews = (queue: AudioQueue): ChannelView[] => {
  const paused = getAllChannelsPauseState(queue);
  return getAllChannelsInfo(queue).flatMap((info, number) =>
    info ? [{ info, number, paused: paused[number] === true }] : []
  );
};

/**
 * The channels the play button resumes: paused by the controls, or by something other than the app
 * (the browser or OS paused the sound, or a resume never started). Never a channel the app paused.
 */
const resumableViews = (connection: Connection, views: ChannelView[]): ChannelView[] => {
  const interrupted = interruptedChannels(connection.queue);
  return views.filter(
    ({ number }) => connection.pausedByControls.has(number) || interrupted.includes(number)
  );
};

/**
 * The channel whose item the controls show: the connected one while it plays; otherwise a channel
 * that plays; otherwise the connected channel's paused item; otherwise a channel the play button
 * would resume.
 */
const shownView = (connection: Connection, views: ChannelView[]): ChannelView | undefined => {
  const connected = views.find(({ number }) => number === connection.channel);
  if (connected && !connected.paused) return connected;
  return views.find(({ paused }) => !paused) ?? connected ?? resumableViews(connection, views)[0];
};

/** The item's title, artist, album and artwork for the controls (null where unsupported). */
const metadataFor = ({ fileName, metadata = {} }: AudioInfo): MediaMetadata | null => {
  if (typeof MediaMetadata === 'undefined') return null;
  const text = {
    album: metadata.album ?? '',
    artist: metadata.artist ?? '',
    title: metadata.title ?? fileName
  };
  // Copy only the fields that are set: the browser type does not accept explicit undefined.
  const artwork = (metadata.artwork ?? []).map(({ sizes, src, type }) => ({
    src,
    ...(sizes === undefined ? {} : { sizes }),
    ...(type === undefined ? {} : { type })
  }));
  // Browsers throw for an artwork address they cannot resolve; the item is then shown without it.
  for (const init of [
    { ...text, artwork },
    { ...text, artwork: [] }
  ]) {
    try {
      return new MediaMetadata(init);
    } catch {
      // Try the next, plainer description.
    }
  }
  return null;
};

/** Whether an item has a known length to show a position against (a live stream has none). */
const hasLength = (info: AudioInfo): boolean => info.duration > 0;

/** Shows where the item is, or takes the position off the controls when given no item. */
const setPosition = (session: MediaSession, info?: AudioInfo): void => {
  try {
    if (info) {
      session.setPositionState({
        duration: info.duration / 1000,
        playbackRate: info.playbackRate,
        position: Math.min(info.currentTime, info.duration) / 1000
      });
    } else {
      session.setPositionState();
    }
  } catch {
    // Older browsers have no setPositionState, and some reject an update while metadata is
    // loading; the next one will work.
  }
};

const setHandler = (
  session: MediaSession,
  action: MediaSessionAction,
  handler: Handler | null
): void => {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Browsers throw for actions they do not support; the others still work.
  }
};

/**
 * Shows a queue on the lock screen, in media notifications and in the browser's media controls,
 * and wires up their buttons. Title, artist, album and artwork come from the item's `metadata`;
 * the file name is the fallback title.
 *
 * The operating system shows one set of controls for all of the page's audio:
 * - **Pause** pauses every channel.
 * - **Play** resumes the channels the controls paused, and the channels the browser or operating
 *   system paused (a phone call, unplugged headphones) or whose resume never started. Channels
 *   your app paused stay paused. When there is no such channel, play resumes the connected channel.
 * - **Stop** clears the connected channel's queue and pauses the other channels, as pause does.
 * - **Seek, next and previous** act on the connected channel.
 * - **The item shown** is the connected channel's while that channel plays; otherwise the item of
 *   a channel that plays (the lowest-numbered one); otherwise the connected channel's paused item;
 *   otherwise the item of a channel that play would resume.
 * - **The state shown** is "playing" while any channel plays (a channel that has an item and is
 *   not paused, also while it loads, waits between two items or is resuming), "paused" while an
 *   item is shown and nothing plays, and "none" when no item is shown: every channel is empty, or
 *   the connected channel is empty and your app paused the others itself.
 *
 * A page has one media session, so one connection is live at a time: connecting again (for
 * another channel or another queue) replaces the earlier connection, whose disconnect function
 * then does nothing.
 *
 * Does nothing (and returns a no-op) where the Media Session API is unavailable.
 * @param options - Channel, queue and seek distance
 * @returns Function that disconnects the controls again
 * @throws RangeError when `channel` is not a channel number of the queue (checked where the
 *   Media Session API exists)
 * @example
 * ```typescript
 * const disconnect = connectMediaSession({ channel: 0 });
 * await queueAudio('/episodes/42.mp3', 0, { metadata: { artist: 'My Podcast', title: 'Episode 42' } });
 * ```
 */
export const connectMediaSession = (options: MediaSessionOptions = {}): Unsubscribe => {
  const session = typeof navigator === 'undefined' ? undefined : navigator.mediaSession;
  if (!session) return () => undefined;
  const queue = options.queue ?? getDefaultAudioQueue();
  const channel = options.channel ?? 0;
  assertChannelNumber(channel, getQueueConfig(queue).maxChannels);
  const live = liveConnection();
  live.disconnect?.();
  const connection: Connection = { channel, pausedByControls: new Set(), queue, session };
  const showState = shower(connection);
  const handlers = actionHandlers(connection, options.seekOffsetMs ?? 10000, showState);
  handlers.forEach(([action, handler]) => setHandler(session, action, handler));
  const unsubscribers = followAllChannels(connection, showState);
  showState();

  const disconnect = (): void => {
    // Only the live connection owns the session: a later connection has taken it over.
    if (live.disconnect !== disconnect) return;
    live.disconnect = undefined;
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    handlers.forEach(([action]) => setHandler(session, action, null));
    session.metadata = null;
    session.playbackState = 'none';
    setPosition(session);
  };
  live.disconnect = disconnect;
  return disconnect;
};

/**
 * Pauses every channel and remembers, for the play button, the ones that were playing or that
 * something other than the app had paused. A channel that is already paused is paused again on
 * purpose: from here on nothing resumes it by itself (the page showing again with
 * `pauseWhenHidden`, a retry of a dropped resume). A channel whose pause was fading out is paused
 * at once and not remembered: the app chose to pause it.
 */
const pauseEverything = (connection: Connection): void => {
  const { pausedByControls, queue } = connection;
  const views = channelViews(queue);
  const fadingOut = fadingOutChannels(queue);
  const toRemember = [
    ...views.filter(({ number, paused }) => !paused && !fadingOut.includes(number)),
    ...resumableViews(connection, views)
  ];
  // Pausing fires events, which forget the channels that are not paused: remember afterwards.
  views.forEach(({ number }) => void pauseChannel(queue, number));
  toRemember.forEach(({ number }) => pausedByControls.add(number));
};

/** Resumes what the play button is for (see resumableViews), or else the connected channel. */
const resumeEverything = (connection: Connection): void => {
  const { channel, queue } = connection;
  const resumable = resumableViews(connection, channelViews(queue));
  if (resumable.length === 0) void resumeChannel(queue, channel);
  resumable.forEach(({ number }) => void resumeChannel(queue, number));
};

/** Media-control buttons mapped to queue operations. */
const actionHandlers = (
  connection: Connection,
  offsetMs: number,
  showState: () => void
): [MediaSessionAction, Handler][] => {
  const { channel, queue } = connection;
  const skipMs = (details: MediaSessionActionDetails): number =>
    typeof details.seekOffset === 'number' ? details.seekOffset * 1000 : offsetMs;
  const handlers: [MediaSessionAction, Handler][] = [
    ['play', () => resumeEverything(connection)],
    [
      'pause',
      () => {
        pauseEverything(connection);
        showState();
      }
    ],
    [
      'stop',
      () => {
        void stopAllAudioInChannel(queue, channel);
        pauseEverything(connection);
        showState();
      }
    ],
    ['nexttrack', () => void stopCurrentAudioInChannel(queue, channel)],
    ['previoustrack', () => seekTo(queue, channel, 0)],
    ['seekbackward', (details) => seekBy(queue, channel, -skipMs(details))],
    ['seekforward', (details) => seekBy(queue, channel, skipMs(details))],
    [
      'seekto',
      (details) => {
        if (typeof details.seekTime === 'number') seekTo(queue, channel, details.seekTime * 1000);
      }
    ]
  ];
  // With `debug: true`, log each button press, so a lock-screen action can be told apart from the
  // OS pausing or resuming playback by itself.
  return handlers.map(([action, handler]) => [
    action,
    (details): void => {
      const { debug, logger } = getQueueConfig(queue);
      if (debug) {
        const at = typeof details.seekTime === 'number' ? ` to ${String(details.seekTime)} s` : '';
        logger?.debug?.(`audioq [channel ${String(channel)}] media session: ${action}${at}`);
      }
      handler(details);
    }
  ]);
};

/**
 * Makes the function that brings the controls up to date: the shown item's title and artwork (set
 * again only when the item changes), the play/pause state, and the position. It runs on every
 * event of every channel, which also puts the state right again when the browser changes it by
 * itself (iOS shows "paused" once the sound it was tracking ends, while another still plays).
 */
const shower = (connection: Connection): (() => void) => {
  const { queue, session } = connection;
  let shownItem: string | undefined;
  // A position may be left from before this connection, so the first update takes it off.
  let positionShown = true;
  return (): void => {
    const views = channelViews(queue);
    const shown = shownView(connection, views);
    const item = shown ? `${String(shown.number)}:${String(shown.info.id)}` : '';
    if (item !== shownItem) {
      shownItem = item;
      session.metadata = shown ? metadataFor(shown.info) : null;
    }
    const playing = views.some(({ paused }) => !paused);
    session.playbackState = playing ? 'playing' : shown ? 'paused' : 'none';
    // Without a length (another item, a live stream, nothing shown) the last position must go:
    // it belongs to an item that is no longer the one shown.
    const positioned = shown !== undefined && hasLength(shown.info);
    if (positioned || positionShown) setPosition(session, positioned ? shown.info : undefined);
    positionShown = positioned;
  };
};

/**
 * Keeps the controls in step with every channel, with one listener per event for all channels
 * (so channels first used later are followed too). A channel that is no longer paused has resumed,
 * was skipped or was cleared: it is not one for the play button anymore.
 */
const followAllChannels = (connection: Connection, showState: () => void): Unsubscribe[] => {
  const { pausedByControls, queue } = connection;
  const follow = keepAcrossReset((): void => {
    pausedByControls.forEach((number) => {
      if (!isChannelPaused(queue, number)) pausedByControls.delete(number);
    });
    showState();
  });
  // queuechange covers an item that is queued but has not started yet (loading, or waiting for a
  // user gesture): none of the other events fires for it.
  return (['queuechange', 'start', 'pause', 'progress', 'resume', 'complete'] as const).map(
    (event) => onEveryChannel(queue, event, follow)
  );
};
