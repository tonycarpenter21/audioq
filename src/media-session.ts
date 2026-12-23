/**
 * @fileoverview Lock-screen and media-notification controls (Media Session API). The connected
 * channel's item is shown; play and pause act on every channel, because the operating system shows
 * one set of controls for all of a page's audio. A standalone function, so apps that do not use it
 * do not ship it.
 */

import type { AudioQueue } from './queue.js';
import {
  getAllChannelsInfo,
  getCurrentAudioInfo,
  getQueueConfig,
  onAudioComplete,
  onAudioPause,
  onAudioProgress,
  onAudioResume,
  onAudioStart,
  pauseChannel,
  resumeChannel,
  seekBy,
  seekTo,
  stopAllAudioInChannel,
  stopCurrentAudioInChannel
} from './queue.js';
import { getDefaultAudioQueue } from './default-queue.js';
import { keepAcrossReset } from './kept-listeners.js';
import type { AudioInfo, AudioMetadata, AudioStartInfo, Unsubscribe } from './types.js';

/** Options for {@link connectMediaSession}. */
export interface MediaSessionOptions {
  /** Channel whose item is shown and that seek, next, previous and stop act on (defaults to 0). */
  channel?: number;
  /** Queue to connect (defaults to the queue behind the top-level functions). */
  queue?: AudioQueue;
  /** Skip distance for the seek-backward/forward buttons when the OS gives none (ms, default 10000). */
  seekOffsetMs?: number;
}

type Handler = (details: MediaSessionActionDetails) => void;

/**
 * Channels the lock screen paused, so play resumes those and leaves alone channels the app paused
 * itself. A channel leaves the set when it resumes or its item ends.
 */
type PausedByControls = Set<number>;

/** Numbers of the channels that are playing (or about to: loading, or a pause still fading out). */
const playingChannels = (queue: AudioQueue): number[] =>
  getAllChannelsInfo(queue).flatMap((info, channel) => (info && !info.isPaused ? [channel] : []));

const setMetadata = (
  session: MediaSession,
  info: Pick<AudioStartInfo, 'fileName' | 'metadata'>
): void => {
  if (typeof MediaMetadata === 'undefined') return;
  const metadata: AudioMetadata = info.metadata ?? {};
  session.metadata = new MediaMetadata({
    album: metadata.album ?? '',
    artist: metadata.artist ?? '',
    // Copy only the fields that are set: the browser type does not accept explicit undefined.
    artwork: (metadata.artwork ?? []).map(({ sizes, src, type }) => ({
      src,
      ...(sizes === undefined ? {} : { sizes }),
      ...(type === undefined ? {} : { type })
    })),
    title: metadata.title ?? info.fileName
  });
};

const setPosition = (session: MediaSession, info: AudioInfo): void => {
  if (!(info.duration > 0) || typeof session.setPositionState !== 'function') return;
  try {
    session.setPositionState({
      duration: info.duration / 1000,
      playbackRate: info.playbackRate,
      position: Math.min(info.currentTime, info.duration) / 1000
    });
  } catch {
    // Some browsers reject position updates while metadata is loading; the next one will work.
  }
};

/**
 * Shows a channel's current item on the lock screen, in media notifications and in the browser's
 * media controls, and wires up their buttons. Title, artist, album and artwork come from the item's
 * `metadata`; the file name is the fallback title.
 *
 * The operating system shows one set of controls for all of the page's audio, so pause pauses
 * every playing channel, and play resumes the channels that pause paused (or the connected channel
 * when the controls paused none). Stop clears the connected channel's queue and pauses the other
 * channels. Seek, next and previous act on the connected channel. The play/pause state shown is
 * "playing" while any channel plays. While the connected channel is empty, the item of a channel
 * that is still playing is shown instead.
 *
 * Does nothing (and returns a no-op) where the Media Session API is unavailable.
 * @param options - Channel, queue and seek distance
 * @returns Function that disconnects the controls again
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
  const pausedByControls: PausedByControls = new Set();
  const showState = shower(session, queue, channel, pausedByControls);
  const handlers = actionHandlers(
    queue,
    channel,
    options.seekOffsetMs ?? 10000,
    pausedByControls,
    showState
  );
  const setHandler = (action: MediaSessionAction, handler: Handler | null): void => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Browsers throw for actions they do not support; the others still work.
    }
  };
  handlers.forEach(([action, handler]) => setHandler(action, handler));
  const unsubscribers = followAllChannels(queue, pausedByControls, showState);
  showState();

  return (): void => {
    unsubscribers.splice(0).forEach((unsubscribe) => unsubscribe());
    handlers.forEach(([action]) => setHandler(action, null));
    session.metadata = null;
    session.playbackState = 'none';
  };
};

/**
 * The state the controls show: playing while any channel plays; paused while the connected channel
 * has an item or the controls paused a channel (so play is offered); otherwise none.
 */
const playbackState = (
  queue: AudioQueue,
  channel: number,
  pausedByControls: PausedByControls
): MediaSessionPlaybackState => {
  if (playingChannels(queue).length > 0) return 'playing';
  if (getCurrentAudioInfo(queue, channel) || pausedByControls.size > 0) return 'paused';
  return 'none';
};

/** Pauses the given channels and remembers them for the play button. */
const pauseAndRemember = (
  queue: AudioQueue,
  channels: number[],
  pausedByControls: PausedByControls
): void => {
  channels.forEach((number) => pausedByControls.add(number));
  channels.forEach((number) => void pauseChannel(queue, number));
};

/** Resumes the channels the controls paused. */
const resumeRemembered = (queue: AudioQueue, pausedByControls: PausedByControls): void => {
  const remembered = [...pausedByControls];
  pausedByControls.clear();
  remembered.forEach((number) => void resumeChannel(queue, number));
};

/** Media-control buttons mapped to queue operations. */
const actionHandlers = (
  queue: AudioQueue,
  channel: number,
  offsetMs: number,
  pausedByControls: PausedByControls,
  showState: () => void
): [MediaSessionAction, Handler][] => {
  const skipMs = (details: MediaSessionActionDetails): number =>
    details.seekOffset !== undefined ? details.seekOffset * 1000 : offsetMs;
  const handlers: [MediaSessionAction, Handler][] = [
    [
      'play',
      () => {
        if (pausedByControls.size > 0) resumeRemembered(queue, pausedByControls);
        else void resumeChannel(queue, channel);
      }
    ],
    ['pause', () => pauseAndRemember(queue, playingChannels(queue), pausedByControls)],
    [
      'stop',
      () => {
        void stopAllAudioInChannel(queue, channel);
        pausedByControls.clear();
        const others = playingChannels(queue).filter((number) => number !== channel);
        pauseAndRemember(queue, others, pausedByControls);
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
        if (details.seekTime !== undefined) seekTo(queue, channel, details.seekTime * 1000);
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
        const at = details.seekTime === undefined ? '' : ` to ${String(details.seekTime)} s`;
        logger?.debug?.(`audioq [channel ${String(channel)}] media session: ${action}${at}`);
      }
      handler(details);
    }
  ]);
};

/**
 * The channel whose item the controls show: the connected one while it has an item, otherwise a
 * channel that is playing, otherwise one the controls paused (so play is offered for it).
 */
const shownChannel = (
  queue: AudioQueue,
  channel: number,
  pausedByControls: PausedByControls
): number | undefined => {
  if (getCurrentAudioInfo(queue, channel)) return channel;
  return playingChannels(queue)[0] ?? [...pausedByControls].sort((a, b) => a - b)[0];
};

/**
 * Makes the function that brings the controls up to date: the shown item's title and artwork (set
 * again only when the item changes), the play/pause state, and the position. It runs on every
 * event of every channel, which also puts the state right again when the browser changes it by
 * itself (iOS shows "paused" once the sound it was tracking ends, while another still plays).
 */
const shower = (
  session: MediaSession,
  queue: AudioQueue,
  channel: number,
  pausedByControls: PausedByControls
): (() => void) => {
  let shownItem = '';
  return (): void => {
    const shown = shownChannel(queue, channel, pausedByControls);
    const info = shown === undefined ? null : getCurrentAudioInfo(queue, shown);
    const item = info ? `${String(shown)}:${String(info.id)}` : '';
    if (item !== shownItem) {
      shownItem = item;
      if (info) setMetadata(session, info);
      else session.metadata = null;
    }
    session.playbackState = playbackState(queue, channel, pausedByControls);
    if (info) setPosition(session, info);
  };
};

/**
 * Keeps the controls in step with every channel. A channel that resumes, or moves on to another
 * item, is no longer one for the play button to resume.
 */
const followAllChannels = (
  queue: AudioQueue,
  pausedByControls: PausedByControls,
  showState: () => void
): Unsubscribe[] =>
  Array.from({ length: getQueueConfig(queue).maxChannels }, (_unused, number) => {
    const forget = keepAcrossReset((): void => {
      pausedByControls.delete(number);
      showState();
    });
    const show = keepAcrossReset((): void => showState());
    return [
      onAudioStart(queue, number, show),
      onAudioPause(queue, number, show),
      onAudioProgress(queue, number, show),
      onAudioResume(queue, number, forget),
      onAudioComplete(queue, number, forget)
    ];
  }).flat();
