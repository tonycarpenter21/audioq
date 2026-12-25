/**
 * @fileoverview QueueEngine: the internal playback engine behind every AudioQueue (channels, item
 * lifecycle, gain, ducking, autoplay unlock). The functions in queue.ts are its public API.
 *
 * Design rules that keep it correct:
 * - Every queue mutation is synchronous, so no locks are needed.
 * - Every async callback (play() results, element events, timers) first checks that its item is
 *   still the current item and not yet released, so stale callbacks can never act.
 * - Items release their element, listeners, timers and Web Audio nodes exactly once (`finalize`).
 */

import { Channel } from './channel.js';
import type { Item } from './channel.js';
import {
  DEFAULT_DUCK_TRANSITION_MS,
  PLAYBACK_RATE_RANGE,
  clampPlaybackRate,
  defaultQueueConfig,
  getFadeConfig,
  mergeQueueConfig
} from './config.js';
import { Emitter } from './emitter.js';
import { peekMemory } from './memory.js';
import {
  categorizeMediaError,
  categorizePlayError,
  isSameOriginSource,
  listen,
  releaseElement,
  resolveUrl,
  toError
} from './media.js';
import { startTween } from './tween.js';
import type { Tween } from './tween.js';
import {
  AudioErrorType,
  EasingType,
  FadeType,
  type AudioCompleteInfo,
  type AudioErrorInfo,
  type AudioInfo,
  type AudioCue,
  type AudioCueInfo,
  type AudioQueueOptions,
  type AudioSource,
  type AudioStartInfo,
  type CompletionReason,
  type ItemOutcome,
  type QueueConfig,
  type QueueManipulationResult,
  type QueueSnapshot,
  type QueuedAudio,
  type Unsubscribe,
  type VolumeConfig,
  type WebAudioMode
} from './types.js';
import {
  assertChannelNumber,
  clampUnit,
  extractFileName,
  MAX_TIMER_MS,
  secondsToMs,
  settleWithin
} from './utils.js';
import {
  WebAudioEngine,
  isIOSDevice,
  isWebAudioSupported,
  shouldUseWebAudio
} from './web-audio.js';

/** Events emitted by a queue, with their payloads. */
export interface QueueEvents {
  complete: AudioCompleteInfo;
  cue: AudioCueInfo;
  error: AudioErrorInfo;
  pause: AudioInfo;
  progress: AudioInfo;
  queuechange: QueueSnapshot;
  resume: AudioInfo;
  start: AudioStartInfo;
}

/**
 * Events that grant "user activation" (permission to start audio) in browsers. pointerdown is
 * deliberately absent: for touch it does not grant activation, so playing there would fail.
 */
const UNLOCK_EVENTS: readonly string[] = ['mousedown', 'keydown', 'pointerup', 'touchend'];
const PROGRESS_EVENTS: readonly string[] = ['timeupdate', 'loadedmetadata', 'pause'];
/** Events after which the position tracker re-plans its next wake-up. */
const POSITION_EVENTS: readonly string[] = [
  'playing',
  'timeupdate',
  'seeked',
  'ratechange',
  'pause'
];
/** How close to `endAt` counts as reaching it (timers and media clocks are not exact). */
const END_TOLERANCE_MS = 10;
/** How far from `startAt` playback may begin before the seek is considered failed. */
const START_TOLERANCE_MS = 250;

/**
 * Validates and sorts cues.
 * @param cues - Cues given to queueAudio
 * @returns Cues sorted by start time (the original objects)
 */
const normalizeCues = (cues: AudioCue[] | undefined): readonly AudioCue[] => {
  if (cues === undefined) return [];
  for (const cue of cues) {
    const validStart = Number.isFinite(cue.startMs) && cue.startMs >= 0;
    const validEnd =
      cue.endMs === undefined || (Number.isFinite(cue.endMs) && cue.endMs > cue.startMs);
    if (!validStart || !validEnd) {
      throw new RangeError('Each cue needs startMs >= 0 and, if given, an endMs after startMs');
    }
  }
  return [...cues].sort((a, b) => a.startMs - b.startMs);
};

/**
 * The next position (ms) after `position` where something happens: a cue starts or ends, the
 * segment ends, or a crossfade begins.
 */
const nextBoundary = (
  item: Item,
  position: number,
  fadeAt: number | undefined
): number | undefined => {
  let next: number | undefined;
  const consider = (value: number | undefined): void => {
    if (value !== undefined && value > position && (next === undefined || value < next))
      next = value;
  };
  consider(item.endAt);
  consider(fadeAt);
  item.cues.forEach((cue) => {
    consider(cue.startMs);
    consider(cue.endMs);
  });
  return next;
};

/** Crossfade length for an item: the channel setting, but at most half of the item. */
const crossfadeLength = (channel: Channel, item: Item, end: number): number =>
  Math.min(channel.crossfadeMs, (end - item.segmentStart) / 2);

/**
 * Internal state and playback machinery: the object behind every AudioQueue. Callers only ever see
 * the opaque AudioQueue type and use the functions of queue.ts, so its members are not public API
 * (the build shortens their names).
 * @internal
 */
export class QueueEngine {
  readonly channels: Map<number, Channel> = new Map();
  config: QueueConfig;
  ducking: VolumeConfig | undefined;
  readonly emitter: Emitter<QueueEvents>;
  globalVolume: number = 1;
  globalMuted: boolean = false;
  nextId: number = 1;
  /** Items whose skipped crossfade was already written to the debug log. */
  readonly noCrossfadeLogged: WeakSet<Item> = new WeakSet();
  /** Items already warned about: cross-origin without CORS, so not panned or analyzed. */
  readonly noRoutingWarned: WeakSet<Item> = new WeakSet();
  unlockArmed: boolean = false;
  visibilityArmed: boolean = false;
  readonly webAudio: WebAudioEngine = new WebAudioEngine();

  /**
   * @param config - Configuration overrides; see {@link QueueConfig}
   */
  constructor(config: Partial<QueueConfig> = {}) {
    this.config = mergeQueueConfig(defaultQueueConfig(), config);
    this.emitter = new Emitter<QueueEvents>(
      (error) => this.config.logger?.error('audioq: error in event listener', error),
      (event, channel, payload) => {
        if (this.config.debug && event !== 'progress') {
          this.config.logger?.debug?.(`audioq [channel ${String(channel)}] ${event}`, payload);
        }
      }
    );
    this.syncVisibilityListener();
  }

  subscribe<K extends keyof QueueEvents>(
    event: K,
    channelNumber: number,
    callback: (payload: QueueEvents[K]) => void
  ): Unsubscribe {
    assertChannelNumber(channelNumber, this.config.maxChannels);
    return this.emitter.on(event, channelNumber, callback);
  }

  channel(channelNumber: number): Channel {
    assertChannelNumber(channelNumber, this.config.maxChannels);
    let channel = this.channels.get(channelNumber);
    if (!channel) {
      channel = new Channel(channelNumber);
      channel.duckFactor = this.duckTargetFor(channelNumber);
      channel.duckTarget = channel.duckFactor;
      this.channels.set(channelNumber, channel);
    }
    return channel;
  }

  existing(channelNumber: number): Channel | undefined {
    return this.channels.get(channelNumber);
  }

  perChannel<T>(read: (channel: Channel | undefined) => T): T[] {
    const highest = Math.max(-1, ...this.channels.keys());
    return Array.from({ length: highest + 1 }, (_unused, n) => read(this.channels.get(n)));
  }

  /**
   * Whether a channel holding `length` items can take one more: `'room'`, or `'drop-oldest'` when
   * the oldest waiting item must go first. Throws when the queue is full. Changes nothing.
   */
  roomFor(channel: Channel, override: number | undefined, length: number): 'drop-oldest' | 'room' {
    const limit = override ?? channel.maxQueueSize ?? this.config.defaultMaxQueueSize;
    if (limit === undefined || length < limit) return 'room';
    if (this.config.showQueueWarnings) {
      this.config.logger?.warn(
        `audioq: queue limit ${limit} reached on channel ${channel.channelNumber}`
      );
    }
    if (this.config.dropOldestWhenFull && length > 1) return 'drop-oldest';
    throw new Error(`Queue size limit exceeded for channel ${channel.channelNumber}`);
  }

  /** Removes the oldest waiting item (the one after the current item). */
  dropOldestWaiting(channel: Channel): void {
    const [dropped] = channel.items.splice(1, 1);
    if (dropped) this.finalize(dropped, 'removed');
  }

  createItem(
    source: AudioSource,
    channelNumber: number,
    options: AudioQueueOptions
  ): { handle: QueuedAudio; item: Item } {
    const startAt = Number.isFinite(options.startAt) ? Math.max(0, options.startAt as number) : 0;
    const endAt = options.endAt;
    if (endAt !== undefined && !(Number.isFinite(endAt) && endAt > startAt)) {
      throw new RangeError('endAt must be a finite number of milliseconds after startAt');
    }
    const cues = normalizeCues(options.cues);
    // Last, once nothing can reject anymore: it may create an object URL that the item then owns.
    const { fileName, objectUrl, src } = this.resolveSource(source, options);
    return this.buildItem(channelNumber, {
      crossOrigin: options.crossOrigin,
      cues,
      endAt,
      fileName,
      loop: options.loop === true,
      metadata: options.metadata,
      objectUrl,
      playbackRate: clampPlaybackRate(options.playbackRate),
      segmentStart: startAt,
      src,
      startAt,
      volume: clampUnit(options.volume ?? 1)
    });
  }

  /**
   * Works out where an item plays from. Blobs and preloaded URLs play from memory through an
   * object URL owned by the item; `src` stays the URL the caller gave.
   */
  resolveSource(
    source: AudioSource,
    options: AudioQueueOptions
  ): { fileName: string; objectUrl: string | undefined; src: string } {
    if (typeof source !== 'string') {
      const objectUrl = URL.createObjectURL(source);
      const name = (source as Blob & { name?: unknown }).name;
      const fileName =
        typeof name === 'string' && name.length > 0 ? name : (options.metadata?.title ?? 'audio');
      return { fileName, objectUrl, src: objectUrl };
    }
    const src = resolveUrl(source);
    const memory = peekMemory(this)?.files.get(src);
    const objectUrl = memory === undefined ? undefined : URL.createObjectURL(memory);
    return { fileName: extractFileName(src), objectUrl, src };
  }

  /** Creates an item plus its public handle from already-normalized settings. */
  buildItem(
    channelNumber: number,
    settings: Pick<
      Item,
      | 'crossOrigin'
      | 'cues'
      | 'endAt'
      | 'fileName'
      | 'loop'
      | 'metadata'
      | 'objectUrl'
      | 'playbackRate'
      | 'segmentStart'
      | 'src'
      | 'startAt'
      | 'volume'
    >
  ): { handle: QueuedAudio; item: Item } {
    let resolveStarted: (started: boolean) => void = () => undefined;
    let resolveFinished: (outcome: ItemOutcome) => void = () => undefined;
    const started: Promise<boolean> = new Promise((resolve) => (resolveStarted = resolve));
    const finished: Promise<ItemOutcome> = new Promise((resolve) => (resolveFinished = resolve));
    const item: Item = {
      ...settings,
      activeCues: new Set(),
      blocked: false,
      channelNumber,
      countedTo: undefined,
      disposers: [],
      element: undefined,
      id: this.nextId++,
      // Playback begins at startAt: point cues before it were never passed.
      lastCueMs: settings.startAt - 1,
      loadTimer: undefined,
      ownSeeks: 0,
      playedMs: 0,
      playRequested: false,
      positionTimer: undefined,
      reloading: undefined,
      resolveFinished,
      resolveStarted,
      retryListener: undefined,
      route: undefined,
      settled: false,
      started: false
    };
    const handle: QueuedAudio = {
      channelNumber,
      finished,
      id: item.id,
      metadata: item.metadata,
      src: item.src,
      started
    };
    return { handle, item };
  }

  /** A handle for a call that was ignored (dedupe): it never plays. */
  skippedHandle(channelNumber: number, src: string, options: AudioQueueOptions): QueuedAudio {
    return {
      channelNumber,
      finished: Promise.resolve('skipped'),
      id: this.nextId++,
      metadata: options.metadata,
      src,
      started: Promise.resolve(false)
    };
  }

  /**
   * Adds an already-validated source to a channel (the body of queueAudio). Every check that can
   * reject runs before the channel changes, so a rejected call stops, drops and records nothing.
   */
  enqueue(
    channel: Channel,
    source: AudioSource,
    url: string | undefined,
    options: AudioQueueOptions
  ): QueuedAudio {
    const channelNumber = channel.channelNumber;
    const dedupeMs = options.dedupeMs ?? 0;
    const now = Date.now();
    const dedupe = url !== undefined && dedupeMs > 0;
    if (dedupe && channel.isRecent(url, now))
      return this.skippedHandle(channelNumber, url, options);
    const { handle, item } = this.createItem(url ?? source, channelNumber, options);
    const interrupt = options.interrupt === true;
    let room: 'drop-oldest' | 'room';
    try {
      room = this.roomFor(channel, options.maxQueueSize, interrupt ? 0 : channel.items.length);
    } catch (error) {
      this.finalize(item, 'removed');
      throw error;
    }
    if (dedupe) channel.markRecent(url, now + dedupeMs);
    const wasPaused = channel.paused;
    const replaced = interrupt ? this.takeItems(channel) : [];
    if (room === 'drop-oldest') this.dropOldestWaiting(channel);
    if (options.addToFront === true && channel.items.length > 0) {
      channel.items.splice(1, 0, item);
    } else {
      channel.items.push(item);
    }
    // The interrupting item is already in place, so whatever a complete listener queues while the
    // replaced items are reported plays after it.
    this.releaseItems(channel, replaced);
    this.emitQueueChange(channel);
    this.refresh(channel);
    if (interrupt && wasPaused) this.emitResumed(channel);
    return handle;
  }

  /** Tells resume listeners that a paused channel plays again (a skip or an interrupt did it). */
  emitResumed(channel: Channel): void {
    const head = channel.head;
    if (!head || channel.paused) return;
    this.emitter.emit('resume', channel.channelNumber, this.describeHead(channel, head));
  }

  /**
   * How many waiting items get an element (and start loading) ahead of their turn. None on iOS:
   * there, an element created and loaded outside a tap while another one plays can fire 'playing'
   * and then never advance, stalling the queue, while an element created when its turn comes
   * plays normally (measured on iPhone with the demo's device diagnostics).
   * @returns The number of upcoming items to preload
   */
  prefetchLimit(): number {
    return isIOSDevice() ? 0 : this.config.prefetchCount;
  }

  /** Makes sure the current item is playing (unless paused) and upcoming items are preloaded. */
  refresh(channel: Channel): void {
    const prefetchLimit = this.prefetchLimit();
    channel.items.forEach((item, index) => {
      if (index <= prefetchLimit) this.ensureElement(channel, item);
      else if (item.element) this.unload(item);
    });
    const head = channel.head;
    const waiting = channel.gapTimer !== undefined;
    if (head && !channel.paused && !head.playRequested && !head.blocked && !waiting) {
      void this.play(channel, head);
    }
    // The queue changed, so the next crossfade (which depends on there being a next item) moved.
    if (head?.started === true) this.trackPosition(channel, head);
    this.updateDucking();
  }

  ensureElement(channel: Channel, item: Item): HTMLAudioElement {
    if (item.element) return item.element;
    const element = new Audio();
    element.preload = 'auto';
    // Segments (endAt) loop themselves; a native loop would replay the whole file.
    element.loop = item.loop && item.endAt === undefined;
    element.preservesPitch = true;
    if (item.crossOrigin !== undefined) element.crossOrigin = item.crossOrigin;
    element.src = item.objectUrl ?? item.src;
    item.element = element;
    const whenHead =
      (action: () => void): (() => void) =>
      (): void => {
        if (channel.head === item && !item.settled) action();
      };
    item.disposers.push(
      listen(
        element,
        'playing',
        whenHead(() => this.onPlaying(channel, item))
      ),
      listen(
        element,
        'ended',
        whenHead(() => this.onEnded(channel, item))
      ),
      listen(
        element,
        'pause',
        whenHead(() => this.onElementPause(channel, item, element))
      ),
      listen(
        element,
        'play',
        whenHead(() => this.onElementPlay(channel, item, element))
      ),
      listen(element, 'loadedmetadata', () => this.onLoadedMetadata(item, element)),
      listen(element, 'seeking', () => this.onSeeking(item)),
      listen(element, 'error', () => {
        if (channel.outgoing === item) this.stopOutgoing(channel);
        else if (!item.settled) this.onElementError(channel, item);
      }),
      ...POSITION_EVENTS.map((type) =>
        listen(
          element,
          type,
          whenHead(() => this.trackPosition(channel, item))
        )
      ),
      ...PROGRESS_EVENTS.map((type) =>
        listen(
          element,
          type,
          whenHead(() => this.emitProgress(channel, item))
        )
      )
    );
    this.routeThroughWebAudio(channel, item, element);
    return element;
  }

  /**
   * Routes an element through Web Audio when it needs it: always in 'force' mode; when its channel
   * is panned or analyzed; and on iOS ('auto') once its volume is between silent and full, because
   * iOS ignores element volume. Routing on iOS is kept to that minimum on purpose: there, an
   * element routed through Web Audio loses lock-screen and background playback, and replays
   * buffered audio when resumed (the "Pause: Web Audio" runs of the demo's device diagnostics;
   * see reloadAtPosition).
   */
  routeThroughWebAudio(channel: Channel, item: Item, element: HTMLAudioElement): void {
    if (item.route) return;
    const forFeature = this.needsWebAudioFeature(channel);
    if (!forFeature && !this.needsWebAudioVolume(channel)) return;
    const pageUrl = typeof location === 'undefined' ? undefined : location.href;
    // Cross-origin media without CORS plays as silence through Web Audio, so only route sources
    // that are same-origin, preloaded, or explicitly loaded with CORS.
    const elementSource = item.objectUrl ?? item.src;
    if (item.crossOrigin === undefined && !isSameOriginSource(elementSource, pageUrl)) {
      if (forFeature && !this.noRoutingWarned.has(item)) {
        this.noRoutingWarned.add(item);
        this.config.logger?.warn(
          `audioq: cannot pan or analyze ${item.fileName}: cross-origin without CORS`
        );
      }
      return;
    }
    const gain = channel.effectiveGain(this.masterGain());
    item.route = this.webAudio.connect(element, gain, channel.pan, channel.analyzer);
    // Routed audio is controlled by the gain node; the element itself plays at full volume and
    // unmuted (it may have been muted for silence before it was routed).
    if (item.route) {
      element.volume = 1;
      element.muted = false;
    }
  }

  /** The channel's own Web Audio mode (setChannelWebAudio), or else the queue's. */
  webAudioModeOf(channel: Channel): WebAudioMode {
    return channel.webAudio ?? this.config.webAudio;
  }

  /** Panning and analyzers need Web Audio on every platform. */
  needsWebAudioFeature(channel: Channel): boolean {
    const wanted = channel.pan !== 0 || channel.analyzer !== undefined;
    return wanted && this.webAudioModeOf(channel) !== 'off' && isWebAudioSupported();
  }

  /** Volume needs Web Audio in 'force' mode, and on iOS while it is between silent and full. */
  needsWebAudioVolume(channel: Channel): boolean {
    const mode = this.webAudioModeOf(channel);
    if (!shouldUseWebAudio(mode)) return false;
    const gain = channel.effectiveGain(this.masterGain());
    return mode === 'force' || (gain > 0 && gain < 1);
  }

  /**
   * Applies a channel's pan and analyzer to every item that has an element (the playing one, one
   * fading out, and preloaded ones waiting their turn), routing them through Web Audio first if
   * needed.
   */
  applyWebAudio(channel: Channel): void {
    for (const item of [...channel.items, channel.outgoing]) {
      if (!item?.element) continue;
      this.routeThroughWebAudio(channel, item, item.element);
      if (!item.route) continue;
      this.webAudio.setPan(item.route, channel.pan);
      if (channel.analyzer) this.webAudio.setOutput(item.route, channel.analyzer);
    }
    this.applyGain(channel);
  }

  play(channel: Channel, item: Item): Promise<void> {
    const element = this.ensureElement(channel, item);
    item.playRequested = true;
    this.applyGain(channel);
    this.applyRate(channel);
    this.applyStartAt(item, element);
    this.startLoadTimer(channel, item);
    let attempt: Promise<void>;
    try {
      attempt = Promise.resolve(element.play());
    } catch (error) {
      attempt = Promise.reject(toError(error, 'play() threw'));
    }
    return attempt.then(
      () => undefined,
      (error: unknown) => this.onPlayRejected(channel, item, error)
    );
  }

  onPlaying(channel: Channel, item: Item): void {
    item.blocked = false;
    this.clearLoadTimer(item);
    this.cancelRetry(item);
    if (!this.hasBlockedItems()) this.disarmUnlock();
    if (item.started) return;
    this.checkStartAt(item);
    item.started = true;
    item.countedTo = this.positionOf(item);
    item.resolveStarted(true);
    this.emitter.emit('start', channel.channelNumber, {
      channelNumber: channel.channelNumber,
      duration: secondsToMs(item.element?.duration ?? NaN),
      fileName: item.fileName,
      id: item.id,
      metadata: item.metadata,
      src: item.src
    });
  }

  onPlayRejected(channel: Channel, item: Item, error: unknown): void {
    const { message, name } = toError(error, '');
    this.debugLog(channel, `play() of ${item.fileName} was refused: ${name} ${message}`.trim());
    if (channel.head !== item || item.settled || channel.paused) return;
    const type = categorizePlayError(error);
    if (type === null) {
      // Interrupted. Usually by a pause or a source change; but if the channel should be playing and
      // the element stayed paused, nothing will start it again.
      if (item.started && item.element?.paused === true) this.pauseStalled(channel, item);
      return;
    }
    if (type === AudioErrorType.AutoplayBlocked) {
      this.onAutoplayBlocked(channel, item, toError(error, 'Autoplay was blocked'));
      return;
    }
    this.fail(channel, item, type, toError(error, 'Playback failed'));
  }

  /**
   * The browser refused to play without a user gesture. An item that has never played waits for
   * one (`blocked`; see unlockBlocked). One that has played before was resumed without a gesture
   * (by a timer, or as the page became visible): its channel reports paused again, so any resume
   * can start it.
   */
  onAutoplayBlocked(channel: Channel, item: Item, error: Error): void {
    this.clearLoadTimer(item);
    if (!item.blocked) {
      item.blocked = !item.started;
      const waiting = channel.items.length - 1;
      this.emitError(channel, item, AudioErrorType.AutoplayBlocked, error, waiting);
    }
    // An error listener may have skipped, stopped or paused the item; then nothing is left to do.
    if (channel.head !== item || channel.paused) return;
    if (item.started) this.pauseStalled(channel, item);
    else this.armUnlock();
  }

  onElementError(channel: Channel, item: Item): void {
    const mediaError = item.element?.error;
    const type = categorizeMediaError(mediaError);
    const message = mediaError?.message ?? '';
    const error = new Error(message === '' ? `Media error (${type})` : message);
    if (channel.head === item) {
      this.fail(channel, item, type, error);
      return;
    }
    // A waiting item failed while preloading: drop it now so it never interrupts playback.
    const index = channel.items.indexOf(item);
    if (index > 0) channel.items.splice(index, 1);
    this.emitError(channel, item, type, error, channel.items.length - 1);
    this.finalize(item, 'error');
    this.emitQueueChange(channel);
    this.refresh(channel);
  }

  fail(channel: Channel, item: Item, type: AudioErrorType, error: Error): void {
    this.emitError(channel, item, type, error, channel.items.length - 1);
    // An error listener may already have skipped or stopped the item; never advance twice.
    if (channel.head === item && !item.settled) this.advance(channel, 'error');
  }

  /**
   * Removes the current item and moves on to the next one. With repeat mode 'all', an item that
   * ended or was skipped goes to the end of the queue; one that failed does not.
   */
  advance(channel: Channel, reason: CompletionReason): void {
    const head = channel.items.shift();
    if (!head) return;
    if (reason !== 'error' && channel.repeat === 'all')
      channel.items.push(this.copyForRepeat(head));
    // Skipping (`stopped`) plays the next item; an item that ends or fails while the user paused
    // (or while a pause is fading out) leaves the channel paused on the next item.
    const wasPaused = channel.paused;
    const pauseIntent = wasPaused || channel.pendingPause;
    const stayPaused = reason !== 'stopped' && pauseIntent && channel.items.length > 0;
    channel.paused = stayPaused;
    channel.pendingPause = false;
    if (!stayPaused) channel.hiddenPause = false;
    this.resetFade(channel);
    this.retire(channel, head, reason, channel.items.length);
    this.emitQueueChange(channel);
    this.startGap(channel);
    this.refresh(channel);
    const next = channel.head;
    if (stayPaused && !wasPaused && next) {
      this.emitter.emit('pause', channel.channelNumber, this.describeHead(channel, next));
    }
    // Skipping while paused plays the next item, so pause/resume listeners hear the channel resume.
    if (wasPaused && !stayPaused) this.emitResumed(channel);
  }

  /** Reports a finished item (complete event and history), then releases it. */
  retire(channel: Channel, item: Item, reason: CompletionReason, remainingInQueue: number): void {
    this.report(channel, item, reason, remainingInQueue);
    this.finalize(item, reason);
  }

  /** Emits the complete event for an item and records it in the channel history. */
  report(channel: Channel, item: Item, reason: CompletionReason, remainingInQueue: number): void {
    this.countPlayed(item);
    const entry = {
      channelNumber: channel.channelNumber,
      fileName: item.fileName,
      id: item.id,
      metadata: item.metadata,
      playedMs: item.playedMs,
      reason,
      src: item.src
    };
    this.emitter.emit('complete', channel.channelNumber, { ...entry, remainingInQueue });
    channel.remember({ ...entry, finishedAt: Date.now() }, this.config.historySize);
  }

  /** Removes every item from a channel: the current one is reported as stopped. */
  clearChannel(channel: Channel): void {
    const removed = this.takeItems(channel);
    this.releaseItems(channel, removed);
    if (removed.length > 0) this.emitQueueChange(channel);
    this.updateDucking();
  }

  /**
   * Takes every item off a channel and resets its pause, gap and fades. The caller reports and
   * releases the items with releaseItems.
   */
  takeItems(channel: Channel): Item[] {
    const removed = channel.items.splice(0, channel.items.length);
    channel.paused = false;
    channel.pendingPause = false;
    channel.hiddenPause = false;
    channel.clearGap();
    this.stopOutgoing(channel);
    this.resetFade(channel);
    return removed;
  }

  /** Releases items taken off a channel; the one that was current is reported as stopped. */
  releaseItems(channel: Channel, removed: readonly Item[]): void {
    const [head, ...rest] = removed;
    if (head) this.retire(channel, head, 'stopped', channel.items.length);
    rest.forEach((item) => this.finalize(item, 'removed'));
  }

  /** An item reached its end: loop its segment, repeat it, re-queue it, or move on. */
  onEnded(channel: Channel, item: Item): void {
    // A looping segment whose file ends before `endAt` (or at it, before the position check).
    if (item.loop && item.endAt !== undefined) {
      this.loopSegment(channel, item);
      return;
    }
    if (channel.repeat === 'one') {
      this.retireForRepeat(channel, item);
      return;
    }
    this.advance(channel, 'ended');
  }

  /** Repeat-one: report the play-through, then play the same item again from the start. */
  retireForRepeat(channel: Channel, item: Item): void {
    this.report(channel, item, 'ended', channel.items.length - 1);
    this.exitCues(item);
    // Not started: the pause below is the engine's own, and the position is not followed (cues,
    // played time) until the item plays again.
    item.started = false;
    item.playRequested = false;
    item.startAt = 0;
    item.lastCueMs = item.segmentStart - 1;
    item.playedMs = 0;
    item.countedTo = undefined;
    const element = item.element;
    if (element) {
      // A segment that reached endAt is still playing (a file that ended is not). Pausing keeps the
      // gap silent, and the play() that follows fires `playing` again, which marks the restart.
      element.pause();
      this.seek(item, element, item.segmentStart);
    }
    this.startGap(channel);
    this.refresh(channel);
  }

  /** Repeat-all: a fresh copy of a finished item for the end of the queue. */
  copyForRepeat(item: Item): Item {
    const { item: copy } = this.buildItem(item.channelNumber, {
      crossOrigin: item.crossOrigin,
      cues: item.cues,
      endAt: item.endAt,
      fileName: item.fileName,
      loop: item.loop,
      metadata: item.metadata,
      objectUrl: item.objectUrl,
      playbackRate: item.playbackRate,
      segmentStart: item.segmentStart,
      src: item.src,
      startAt: item.segmentStart,
      volume: item.volume
    });
    // The copy now owns the Blob's object URL, so releasing the original must not revoke it.
    item.objectUrl = undefined;
    return copy;
  }

  /**
   * Handles everything tied to the playback position (cues, segment ends, crossfades) and sleeps
   * until the next of those moments. Browsers only report the position about 4 times a second,
   * which is too coarse for short sprites, so a timer wakes the tracker at the exact time.
   */
  trackPosition(channel: Channel, item: Item): void {
    if (item.positionTimer !== undefined) clearTimeout(item.positionTimer);
    item.positionTimer = undefined;
    const element = item.element;
    if (!element || !this.isFollowed(channel, item)) return;
    this.countPlayed(item);
    const position = this.positionOf(item);
    this.updateCues(channel, item, position);
    // A cue listener may have stopped the item. While an iOS resume reloads the element the position
    // is the remembered one, which no seek moves: the reloaded element's events plan what is next.
    if (!this.isFollowed(channel, item) || item.reloading) return;
    if (channel.paused || element.paused) return;
    if (item.endAt !== undefined && position >= item.endAt - END_TOLERANCE_MS) {
      this.reachSegmentEnd(channel, item);
      return;
    }
    const fadeAt = this.crossfadeStart(channel, item, element);
    if (fadeAt !== undefined && position >= fadeAt) {
      this.beginCrossfade(channel, item, element);
      return;
    }
    const next = nextBoundary(item, position, fadeAt);
    if (next === undefined) return;
    const delay = (next - position) / Math.max(element.playbackRate, PLAYBACK_RATE_RANGE[0]);
    item.positionTimer = setTimeout(
      () => this.trackPosition(channel, item),
      Math.min(Math.max(delay, 0), MAX_TIMER_MS)
    );
  }

  /**
   * Whether an item's position is followed (cues, segment end, crossfade, played time): it is the
   * current item and has started. Before it starts, or starts again for a repeat, nothing is.
   */
  isFollowed(channel: Channel, item: Item): boolean {
    return channel.head === item && item.started && !item.settled;
  }

  /** Fires enter/exit events for cues the position moved into or out of. */
  updateCues(channel: Channel, item: Item, position: number): void {
    // After a jump back (a seek, a loop starting over) a point cue exactly where it landed fires,
    // as it does when playback or a forward seek arrives on it.
    const last = position < item.lastCueMs ? position - 1 : item.lastCueMs;
    item.lastCueMs = position;
    for (const [index, cue] of item.cues.entries()) {
      // A cue listener stopped the item: its remaining cues stay silent.
      if (item.settled) return;
      if (cue.endMs === undefined) {
        if (last < cue.startMs && cue.startMs <= position) this.emitCue(channel, item, index, true);
        continue;
      }
      const inside = position >= cue.startMs && position < cue.endMs;
      if (inside === item.activeCues.has(index)) continue;
      if (inside) item.activeCues.add(index);
      else item.activeCues.delete(index);
      this.emitCue(channel, item, index, inside);
    }
  }

  /** Ends every ranged cue still active on an item (it stopped, ended or restarted). */
  exitCues(item: Item): void {
    const channel = this.channels.get(item.channelNumber);
    const active = [...item.activeCues];
    item.activeCues.clear();
    if (channel) active.forEach((index) => this.emitCue(channel, item, index, false));
  }

  emitCue(channel: Channel, item: Item, index: number, active: boolean): void {
    const cue = item.cues[index];
    if (!cue) return;
    this.emitter.emit('cue', channel.channelNumber, {
      active,
      channelNumber: channel.channelNumber,
      cue,
      fileName: item.fileName,
      id: item.id,
      index,
      metadata: item.metadata,
      src: item.src
    });
  }

  /** The position reached `endAt`: loop the segment, or treat it as the end of the file. */
  reachSegmentEnd(channel: Channel, item: Item): void {
    if (item.loop && item.element) {
      this.loopSegment(channel, item);
      return;
    }
    this.onEnded(channel, item);
  }

  /** Jumps back to the start of a looping segment (and plays on if the file had ended). */
  loopSegment(channel: Channel, item: Item): void {
    const element = item.element;
    const end = item.endAt;
    if (!element || end === undefined) return;
    this.exitCues(item);
    this.seek(item, element, item.segmentStart);
    if (element.paused && !channel.paused) void this.play(channel, item);
    // Plan ahead only once the jump took effect. A source that cannot seek stays past the end, and
    // planning from there would come straight back here; its next event tries again instead.
    if (this.positionOf(item) < end - END_TOLERANCE_MS) this.trackPosition(channel, item);
  }

  /** Where the crossfade into the next item should start, if one applies. */
  crossfadeStart(channel: Channel, item: Item, element: HTMLAudioElement): number | undefined {
    const end = item.endAt ?? secondsToMs(element.duration);
    const hasNext = channel.items.length > 1 || channel.repeat === 'all';
    if (channel.crossfadeMs <= 0 || item.loop || channel.repeat === 'one') return undefined;
    if (!hasNext || channel.pendingPause || !(end > item.segmentStart)) return undefined;
    if (!this.canFadeOut(channel, item)) return undefined;
    return end - crossfadeLength(channel, item, end);
  }

  /**
   * Whether an item can fade out for a crossfade. iOS ignores element volume, so an item that is
   * not routed through Web Audio there (webAudio 'auto' or 'off') would play at full volume over
   * the next one and then cut off; instead the next item starts when this one ends.
   * `setChannelWebAudio(channel, 'force')` routes from the start, so crossfades work.
   */
  canFadeOut(channel: Channel, item: Item): boolean {
    if (item.route || !isIOSDevice()) return true;
    if (!this.noCrossfadeLogged.has(item)) {
      this.noCrossfadeLogged.add(item);
      this.debugLog(channel, `no crossfade after ${item.fileName}: iOS needs Web Audio to fade`);
    }
    return false;
  }

  /** Starts the next item fading in while this one fades out, then lets this one go. */
  beginCrossfade(channel: Channel, item: Item, element: HTMLAudioElement): void {
    const fadeMs = crossfadeLength(channel, item, item.endAt ?? secondsToMs(element.duration));
    const startGain = channel.effectiveGain(this.masterGain());
    channel.items.shift();
    if (channel.repeat === 'all') channel.items.push(this.copyForRepeat(item));
    this.report(channel, item, 'ended', channel.items.length);
    this.exitCues(item);
    this.stopOutgoing(channel);
    channel.outgoing = item;
    const tween = startTween({
      duration: fadeMs,
      easing: EasingType.Linear,
      from: startGain,
      onUpdate: (value) => this.setItemGain(item, value),
      to: 0
    });
    channel.outgoingTween = tween;
    void tween.done.then(() => {
      if (channel.outgoing === item) this.stopOutgoing(channel);
    });
    channel.fadeTween?.cancel();
    channel.fadeFactor = 0;
    this.emitQueueChange(channel);
    this.refresh(channel);
    void this.fade(channel, 1, fadeMs, EasingType.Linear);
  }

  /** Releases the item that is fading out of a crossfade, if any. */
  stopOutgoing(channel: Channel): void {
    const outgoing = channel.outgoing;
    if (!outgoing) return;
    channel.outgoing = undefined;
    channel.outgoingTween?.cancel();
    channel.outgoingTween = undefined;
    this.finalize(outgoing, 'ended');
  }

  setItemGain(item: Item, gain: number): void {
    if (item.route) this.webAudio.setGain(item.route, gain);
    else if (item.element) item.element.volume = gain;
  }

  /** Waits `gapMs` before the next item starts. */
  startGap(channel: Channel): void {
    channel.clearGap();
    if (channel.gapMs <= 0 || channel.items.length === 0) return;
    channel.gapTimer = setTimeout(() => {
      channel.gapTimer = undefined;
      this.refresh(channel);
    }, channel.gapMs);
  }

  /** Releases everything an item holds. Safe to call more than once. */
  finalize(item: Item, outcome: ItemOutcome): void {
    if (item.settled) return;
    item.settled = true;
    item.blocked = false;
    this.exitCues(item);
    this.unload(item);
    if (item.objectUrl !== undefined) URL.revokeObjectURL(item.objectUrl);
    item.objectUrl = undefined;
    if (!item.started) item.resolveStarted(false);
    item.resolveFinished(outcome);
    if (!this.hasBlockedItems()) this.disarmUnlock();
  }

  /** Frees an item's element (network, decoder, listeners, Web Audio) but keeps it queued. */
  unload(item: Item): void {
    this.clearLoadTimer(item);
    this.cancelRetry(item);
    if (item.positionTimer !== undefined) clearTimeout(item.positionTimer);
    item.positionTimer = undefined;
    item.disposers.forEach((dispose) => dispose());
    item.disposers = [];
    if (item.route) this.webAudio.disconnect(item.route);
    item.route = undefined;
    if (item.element) releaseElement(item.element);
    item.element = undefined;
    item.ownSeeks = 0;
    item.playRequested = false;
  }

  /**
   * Waits `loadTimeoutMs` for the `playing` event that follows every play() that works. An item
   * that has never played is skipped with a Timeout error. One that has played before stays in the
   * queue and its channel reports paused again: its resume never started, whether play() was
   * dropped (iOS does that to calls made while the page is in the background; measured: of two
   * channels resumed by one lock-screen press, one stayed silent) or is still waiting for data.
   * An item owed a retry once the page is visible (retryWhenVisible) is kept the same way.
   */
  startLoadTimer(channel: Channel, item: Item): void {
    this.clearLoadTimer(item);
    const timeoutMs = this.config.loadTimeoutMs;
    if (timeoutMs <= 0) return;
    item.loadTimer = setTimeout(() => {
      item.loadTimer = undefined;
      if (channel.head !== item || item.settled || item.blocked || channel.paused) return;
      if (item.started || item.retryListener) {
        this.pauseStalled(channel, item);
        return;
      }
      const error = new Error(`Audio did not start within ${timeoutMs}ms`);
      this.fail(channel, item, AudioErrorType.Timeout, error);
    }, timeoutMs);
  }

  clearLoadTimer(item: Item): void {
    if (item.loadTimer !== undefined) clearTimeout(item.loadTimer);
    item.loadTimer = undefined;
  }

  /**
   * Fades the channel's fade factor to `to`. A fade that starts part-way (resuming during a
   * fade-out, or pausing during a fade-in) takes the matching share of `duration`, so it moves at
   * the usual speed instead of slowly covering a short distance.
   * @returns Whether the fade reached its target (false if something canceled it)
   */
  fade(channel: Channel, to: number, duration: number, easing: EasingType): Promise<boolean> {
    channel.fadeTween?.cancel();
    const tween: Tween = startTween({
      duration: duration * Math.abs(to - channel.fadeFactor),
      easing,
      from: channel.fadeFactor,
      onUpdate: (value) => {
        channel.fadeFactor = value;
        this.applyGain(channel);
      },
      to
    });
    channel.fadeTween = tween;
    return tween.done.then((completed) => {
      if (channel.fadeTween === tween) channel.fadeTween = undefined;
      return completed;
    });
  }

  /** Resume settings: explicit arguments win, then the pause fade's, then the Gentle preset. */
  resumeFadeSettings(
    channel: Channel,
    fadeType: FadeType | undefined,
    duration: number | undefined
  ): { curve: EasingType; length: number } {
    const preset = getFadeConfig(fadeType ?? channel.lastFade?.fadeType ?? FadeType.Gentle);
    return {
      curve: preset.resumeCurve,
      length: duration ?? channel.lastFade?.duration ?? preset.duration
    };
  }

  /** Fades a channel in (or back in) for a resume, which also ends a pause still fading out. */
  fadeIn(
    channel: Channel,
    fadeType: FadeType | undefined,
    duration: number | undefined
  ): Promise<boolean> {
    const { curve, length } = this.resumeFadeSettings(channel, fadeType, duration);
    channel.pendingPause = false;
    return this.fade(channel, 1, length, curve);
  }

  /** Ends any pause or resume fade and sets the fade factor (1 is full volume). */
  resetFade(channel: Channel, fadeFactor: number = 1): void {
    channel.fadeTween?.cancel();
    channel.fadeTween = undefined;
    channel.fadeFactor = fadeFactor;
    this.applyGain(channel);
  }

  duckTargetFor(channelNumber: number): number {
    const ducking = this.ducking;
    if (!ducking) return 1;
    const priority = this.channels.get(ducking.priorityChannel);
    if (!priority || priority.items.length === 0) return 1;
    return channelNumber === ducking.priorityChannel
      ? ducking.priorityVolume
      : ducking.duckingVolume;
  }

  /**
   * Moves every channel towards its ducking target.
   * @param ducking - Settings for the transition; clearVolumeDucking passes the old settings so
   * the restore uses their restoreTransitionDuration
   */
  updateDucking(ducking: VolumeConfig | undefined = this.ducking): void {
    this.channels.forEach((channel) => {
      const target = this.duckTargetFor(channel.channelNumber);
      if (target === channel.duckTarget) return;
      const restoring = target > channel.duckTarget;
      channel.duckTarget = target;
      channel.duckTween?.cancel();
      const duration = restoring
        ? (ducking?.restoreTransitionDuration ?? DEFAULT_DUCK_TRANSITION_MS)
        : (ducking?.duckTransitionDuration ?? DEFAULT_DUCK_TRANSITION_MS);
      const tween = startTween({
        duration,
        easing: ducking?.transitionEasing ?? EasingType.EaseOut,
        from: channel.duckFactor,
        onUpdate: (value) => {
          channel.duckFactor = value;
          this.applyGain(channel);
        },
        to: target
      });
      channel.duckTween = tween;
      // A paused item reports no progress by itself; its volume changed all the same.
      void tween.done.then((completed) => {
        if (completed) this.announceChange([channel]);
      });
    });
  }

  /** Global volume, or 0 while everything is muted. */
  masterGain(): number {
    return this.globalMuted ? 0 : this.globalVolume;
  }

  /** Applies a mute change: new gains everywhere, and a crossfade's fading tail goes silent. */
  applyMute(channels: Iterable<Channel>): void {
    for (const channel of channels) {
      if (this.globalMuted || channel.muted) this.stopOutgoing(channel);
      this.applyGain(channel);
    }
  }

  applyGain(channel: Channel): void {
    const head = channel.head;
    if (!head?.element) return;
    // A volume change can be what makes an item need Web Audio (iOS); routing is idempotent.
    this.routeThroughWebAudio(channel, head, head.element);
    const gain = channel.effectiveGain(this.masterGain());
    if (head.route) {
      this.webAudio.setGain(head.route, gain);
    } else {
      head.element.volume = gain;
      // iOS ignores volume but honors muted, so silence (mute, a full duck) works there too.
      head.element.muted = gain === 0;
    }
  }

  applyRate(channel: Channel): void {
    const element = channel.head?.element;
    if (element) element.playbackRate = channel.effectiveRate();
  }

  /** Jumps to `startAt` once, before the item has played. */
  applyStartAt(item: Item, element: HTMLAudioElement): void {
    if (item.started || item.startAt <= 0) return;
    try {
      this.seek(item, element, item.startAt);
    } catch {
      // Not seekable yet; retried on loadedmetadata.
    }
  }

  /**
   * Seeks can fail silently: a server without HTTP Range support makes the file unseekable until
   * it has downloaded. If playback starts away from `startAt`, seek again once and say why.
   */
  checkStartAt(item: Item): void {
    const element = item.element;
    if (!element || item.startAt <= 0) return;
    if (Math.abs(element.currentTime * 1000 - item.startAt) <= START_TOLERANCE_MS) return;
    this.config.logger?.warn(
      `audioq: ${item.fileName} did not start at ${String(item.startAt)} ms: no HTTP Range support?`
    );
    try {
      this.seek(item, element, item.startAt);
    } catch {
      // Still not seekable; playback continues from where it is.
    }
  }

  /**
   * The browser or OS paused playback (phone call, headphones unplugged, media controls). A `pause`
   * event arrives a moment after the element pauses, so one from our own pause() can arrive after a
   * resume that followed it at once: only an element that is still paused counts.
   */
  onElementPause(channel: Channel, item: Item, element: HTMLAudioElement): void {
    // Our own pauses set channel.paused first; the pause fired right before `ended` is not one.
    if (channel.paused || !element.paused || element.ended || !item.started) return;
    this.pauseInterrupted(channel, item, 'the browser or OS paused playback (not audioq)');
  }

  /** Writes a line to the debug log (`debug: true`), next to the event lines. */
  debugLog(channel: Channel, message: string): void {
    if (!this.config.debug) return;
    try {
      this.config.logger?.debug?.(`audioq [channel ${String(channel.channelNumber)}] ${message}`);
    } catch (error) {
      // A debug logger that throws must not stop playback part-way through an operation.
      this.config.logger?.error('audioq: error in the debug logger', error);
    }
  }

  /**
   * The browser or OS resumed playback (for example from lock-screen controls). A `play` event
   * arrives a moment after play() is called, so one from our own play() can arrive after a pause
   * that followed it at once: only an element that is really playing counts as resumed.
   */
  onElementPlay(channel: Channel, item: Item, element: HTMLAudioElement): void {
    if (!channel.paused || element.paused) return;
    this.debugLog(channel, 'the browser or OS resumed playback (not audioq)');
    channel.paused = false;
    channel.pendingPause = false;
    channel.hiddenPause = false;
    item.playRequested = true;
    this.resetFade(channel);
    this.emitter.emit('resume', channel.channelNumber, this.describeHead(channel, item));
  }

  /**
   * A resume asked for while the page is hidden can be dropped by iOS (measured: a lock-screen play
   * press that reached the page as it woke restarted only one of two channels). The item is then
   * owed another play() once the page is visible. Three things settle the debt first: the item
   * really plays (`playing`), the app pauses the channel, or the item is unloaded (cancelRetry).
   * The debt survives the channel reporting paused in the meantime (the browser paused the element,
   * or the resume timed out): the retry resumes it.
   */
  retryWhenVisible(channel: Channel, item: Item): void {
    if (item.retryListener || typeof document === 'undefined' || !document.hidden) return;
    item.retryListener = listen(document, 'visibilitychange', () => {
      if (document.hidden) return;
      this.cancelRetry(item);
      if (channel.head !== item || item.element?.paused !== true) return;
      this.debugLog(channel, `${item.fileName} did not resume while hidden; playing it again`);
      // A channel paused here was not paused by the app: the app's pauses cancel the retry.
      if (channel.paused) void this.unpause(channel, item);
      else void this.play(channel, item);
    });
  }

  /** Forgets the retry owed to a resume made while the page was hidden (see retryWhenVisible). */
  cancelRetry(item: Item): void {
    item.retryListener?.();
    item.retryListener = undefined;
  }

  /** A resume that did not start: the channel reports paused again, so resuming works. */
  pauseStalled(channel: Channel, item: Item): void {
    this.pauseInterrupted(channel, item, `${item.fileName} did not resume; the channel is paused`);
  }

  /**
   * Marks a channel paused by something other than the app (`interrupted`), for the reason given
   * (written to the debug log). The element is paused too: one still waiting for data would
   * otherwise start by itself later, on a channel that reports paused.
   */
  pauseInterrupted(channel: Channel, item: Item, reason: string): void {
    this.debugLog(channel, reason);
    // A pause that was fading out is now done; left running, its flag would keep the channel
    // paused on the next item after a resume. The pause is then the one the app asked for.
    const pausedByApp = channel.pendingPause;
    channel.fadeTween?.cancel();
    channel.pendingPause = false;
    channel.paused = true;
    channel.interrupted = !pausedByApp;
    item.playRequested = false;
    this.clearLoadTimer(item);
    item.element?.pause();
    this.emitter.emit('pause', channel.channelNumber, this.describeHead(channel, item));
  }

  /**
   * The app asked for a pause. Whatever paused the channel before (the page being hidden, the
   * browser or OS, a resume that stalled), it is paused by the app's choice from here on, so
   * nothing resumes it by itself: not the page showing again, and not a retry of a dropped resume.
   */
  markPausedByApp(channel: Channel): void {
    channel.hiddenPause = false;
    channel.interrupted = false;
    if (channel.head) this.cancelRetry(channel.head);
  }

  /** Pauses a channel now (shared by pauseChannel, fades and pauseWhenHidden). */
  pauseNow(channel: Channel): void {
    const head = channel.head;
    // A pause made because the page was hidden marks itself again after this.
    this.markPausedByApp(channel);
    if (!head || channel.paused) return;
    channel.fadeTween?.cancel();
    this.stopOutgoing(channel);
    channel.pendingPause = false;
    channel.paused = true;
    head.playRequested = false;
    this.clearLoadTimer(head);
    head.element?.pause();
    this.emitter.emit('pause', channel.channelNumber, this.describeHead(channel, head));
  }

  /**
   * Un-pauses a channel and plays its current item: the part every resume shares. The play() is
   * watched (startLoadTimer) and, when made while the page is hidden, retried once the page is
   * visible (retryWhenVisible).
   * @param fadeFactor - Where the volume starts: 1 (full), or 0 for a resume that fades in
   * @returns The play() attempt, or undefined while the channel waits out a gap between items
   */
  unpause(channel: Channel, head: Item, fadeFactor: number = 1): Promise<void> | undefined {
    this.resetFade(channel, fadeFactor);
    channel.paused = false;
    channel.pendingPause = false;
    channel.hiddenPause = false;
    this.prepareResume(head);
    const attempt = channel.gapTimer === undefined ? this.play(channel, head) : undefined;
    if (attempt) this.retryWhenVisible(channel, head);
    this.emitter.emit('resume', channel.channelNumber, this.describeHead(channel, head));
    return attempt;
  }

  /**
   * Resumes a paused channel, or cancels a pause that is still fading out. Resolves once the
   * browser accepted or refused playback, or after `loadTimeoutMs` at most.
   */
  async resumeNow(channel: Channel): Promise<void> {
    const head = channel.head;
    if (!head) return;
    if (channel.pendingPause) {
      // Resumed while a pause is still fading out: fade back in from where it got to, rather than
      // jumping to full volume.
      void this.fadeIn(channel, undefined, undefined);
      return;
    }
    let attempt: Promise<void> | undefined;
    if (channel.paused) attempt = this.unpause(channel, head);
    // Not paused, but waiting for a user gesture: the caller may be one (a lock-screen button).
    else if (head.blocked) attempt = this.play(channel, head);
    if (attempt) await settleWithin(attempt, this.config.loadTimeoutMs);
  }

  /**
   * Resumes a paused channel and fades it in, or fades a pause that is still fading out back in.
   * Resolves when the fade ends.
   */
  async resumeWithFade(
    channel: Channel,
    fadeType: FadeType | undefined,
    duration: number | undefined
  ): Promise<void> {
    const head = channel.head;
    if (!head) return;
    if (!channel.paused && !channel.pendingPause) {
      // Nothing to fade in; an item waiting for a user gesture is tried again, as by resumeNow.
      await this.resumeNow(channel);
      return;
    }
    if (channel.paused) void this.unpause(channel, head, 0);
    await this.fadeIn(channel, fadeType, duration);
  }

  readonly onVisibilityChange = (): void => {
    if (typeof document === 'undefined') return;
    this.channels.forEach((channel) => {
      if (document.hidden) {
        if (!channel.head || channel.paused) return;
        // A pause still fading out is the user's: it stays paused when the page shows again.
        const userPausing = channel.pendingPause;
        this.pauseNow(channel);
        channel.hiddenPause = !userPausing;
      } else if (channel.hiddenPause) {
        void this.resumeNow(channel);
      }
    });
  };

  /** Adds or removes the visibilitychange listener to match `pauseWhenHidden`. */
  syncVisibilityListener(): void {
    if (typeof document === 'undefined') return;
    const wanted = this.config.pauseWhenHidden;
    if (wanted === this.visibilityArmed) return;
    this.visibilityArmed = wanted;
    if (wanted) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      return;
    }
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    // Nothing waits for the page to show again, so the channels paused for a hidden page resume.
    this.channels.forEach((channel) => {
      if (channel.hiddenPause) void this.resumeNow(channel);
    });
  }

  /** Stops a channel and forgets it, synchronously (no awaits, so nothing can interleave). */
  destroyNow(channelNumber: number): void {
    const channel = this.channels.get(channelNumber);
    if (channel) this.clearChannel(channel);
    this.emitter.clearChannel(channelNumber);
    if (channel) {
      // A listener may have queued more while the channel stopped (a playlist that advances itself
      // on complete). Forgotten first, the channel can take nothing more; then that is released too.
      this.channels.delete(channelNumber);
      this.clearChannel(channel);
      channel.cancelTweens();
      channel.analyzer?.disconnect();
    }
    this.updateDucking();
  }

  /** Whether a channel is paused or a pause is fading out (so a toggle should resume). */
  isPausedOrPausing(channelNumber: number): boolean {
    const channel = this.channels.get(channelNumber);
    return channel !== undefined && (channel.paused || channel.pendingPause);
  }

  anyPlaying(): boolean {
    for (const channel of this.channels.values()) {
      if (channel.head && !channel.paused && !channel.pendingPause) return true;
    }
    return false;
  }

  hasBlockedItems(): boolean {
    for (const channel of this.channels.values()) {
      if (channel.head?.blocked === true) return true;
    }
    return false;
  }

  readonly onUserGesture = (): void => this.unlockBlocked();

  /** Retries every blocked, unpaused channel (call from a user gesture). */
  unlockBlocked(): void {
    this.webAudio.resume();
    this.channels.forEach((channel) => {
      const head = channel.head;
      // `blocked` stays set until the `playing` event, so a gesture that does not grant
      // permission does not report the same blocked item again.
      if (head?.blocked === true && !channel.paused) void this.play(channel, head);
    });
  }

  armUnlock(): void {
    if (this.unlockArmed || typeof document === 'undefined') return;
    this.unlockArmed = true;
    UNLOCK_EVENTS.forEach((type) =>
      document.addEventListener(type, this.onUserGesture, { capture: true, passive: true })
    );
  }

  disarmUnlock(): void {
    if (!this.unlockArmed || typeof document === 'undefined') return;
    this.unlockArmed = false;
    UNLOCK_EVENTS.forEach((type) =>
      document.removeEventListener(type, this.onUserGesture, { capture: true })
    );
  }

  checkSlot(channel: Channel | undefined, slot: number, verb: string): string | undefined {
    if (!channel) return 'Channel does not exist';
    const count = channel.items.length;
    if (!Number.isInteger(slot) || slot < 0 || slot >= count) {
      return `Invalid slot number ${String(slot)}: queue has ${count} items`;
    }
    if (slot === 0) {
      return `Cannot ${verb} the currently playing item (index 0)`;
    }
    return undefined;
  }

  afterManipulation(channel: Channel, changed: boolean = true): QueueManipulationResult {
    if (changed) {
      this.emitQueueChange(channel);
      this.refresh(channel);
    }
    return { success: true, updatedQueue: this.snapshot(channel) };
  }

  snapshot(channel: Channel): QueueSnapshot {
    return {
      channelNumber: channel.channelNumber,
      currentIndex: channel.items.length > 0 ? 0 : -1,
      isPaused: channel.paused,
      items: channel.describeItems(),
      totalItems: channel.items.length,
      volume: channel.volume
    };
  }

  emptySnapshot(channelNumber: number): QueueSnapshot {
    return {
      channelNumber,
      currentIndex: -1,
      isPaused: false,
      items: [],
      totalItems: 0,
      volume: 1
    };
  }

  /** Playback position (ms), or where an iOS resume is reloading the element to. */
  positionOf(item: Item): number {
    return item.reloading?.positionMs ?? secondsToMs(item.element?.currentTime ?? 0);
  }

  /**
   * iOS does not resume a paused element cleanly: a plain one jumps about half a second ahead
   * (words are skipped), and one routed through Web Audio replays audio it had buffered (words
   * repeat), with or without a seek first. Reloading the same element and seeking back to the
   * paused position resumes in the right place in both cases (measured on iPhone with the demo's
   * device diagnostics). The element keeps its permission to play and its Web Audio routing.
   * play() is called right after, as for any resume; the seek happens on loadedmetadata.
   * iOS keeps playing a few tens of milliseconds after pause(), so that much is heard again on
   * resume. That is accepted on purpose: an offset tuned to one device would not hold for other
   * devices, audio routes or iOS versions.
   */
  reloadAtPosition(item: Item, element: HTMLAudioElement): void {
    // Paused and resumed again before the last reload finished: that one still knows the position.
    item.reloading ??= { durationMs: this.durationOf(item), positionMs: this.positionOf(item) };
    element.load();
  }

  /** Duration (ms), remembered while an iOS resume reloads the element; 0 while unknown. */
  durationOf(item: Item): number {
    return item.reloading?.durationMs ?? secondsToMs(item.element?.duration ?? NaN);
  }

  /**
   * The part of the file (ms) an item plays and can be moved within: `startAt` to `endAt` for a
   * segment (an item with `endAt`), otherwise the whole file. `end` is 0 while the length of the
   * file is unknown.
   */
  rangeOf(item: Item): { end: number; start: number } {
    const fileEnd = this.durationOf(item);
    if (item.endAt === undefined) return { end: fileEnd, start: 0 };
    return {
      end: fileEnd > 0 ? Math.min(item.endAt, fileEnd) : item.endAt,
      start: item.segmentStart
    };
  }

  /** Moves an item to a position (ms, kept inside its range), even while it is reloading. */
  seekItem(item: Item, positionMs: number): void {
    const { end, start } = this.rangeOf(item);
    const target = Math.max(start, end > 0 ? Math.min(positionMs, end) : positionMs);
    if (item.reloading) {
      item.reloading.positionMs = target;
      if (item.countedTo !== undefined) item.countedTo = target;
    } else if (item.element) {
      this.seek(item, item.element, target);
    }
  }

  /**
   * Moves an element to a position (ms). Every seek the engine makes goes through here, so the
   * audio played is counted up to the jump and again from where it lands, never across it.
   */
  seek(item: Item, element: HTMLAudioElement, positionMs: number): void {
    this.countPlayed(item);
    const counting = item.countedTo !== undefined;
    item.countedTo = undefined;
    item.ownSeeks++;
    try {
      element.currentTime = positionMs / 1000;
    } finally {
      // Also when the element refuses the seek: counting goes on from wherever it is.
      if (counting) item.countedTo = this.positionOf(item);
    }
  }

  /** Adds the audio played since the position was last looked at to the item's played time. */
  countPlayed(item: Item): void {
    const from = item.countedTo;
    if (from === undefined) return;
    const position = this.positionOf(item);
    if (position > from) item.playedMs += position - from;
    item.countedTo = position;
  }

  /**
   * The element began a seek. One the engine made is already accounted for; any other is a file
   * with `loop` starting over by itself, which played to its end first.
   */
  onSeeking(item: Item): void {
    if (item.ownSeeks > 0) {
      item.ownSeeks--;
      return;
    }
    const from = item.countedTo;
    const position = this.positionOf(item);
    if (from === undefined || item.element?.loop !== true || position >= from) return;
    item.playedMs += Math.max(0, this.durationOf(item) - from) + position;
    item.countedTo = position;
  }

  /** Before playing a paused item again: on iOS, reload it and seek back (see reloadAtPosition). */
  prepareResume(item: Item): void {
    if (item.started && item.element && isIOSDevice()) this.reloadAtPosition(item, item.element);
  }

  /** Positions a freshly loaded element: back to the paused point after a reload, or at startAt. */
  onLoadedMetadata(item: Item, element: HTMLAudioElement): void {
    this.finishReload(item, element);
    this.applyStartAt(item, element);
  }

  /** Moves a reloaded element back to where it was paused (see reloadAtPosition). */
  finishReload(item: Item, element: HTMLAudioElement): void {
    const reloading = item.reloading;
    if (!reloading) return;
    item.reloading = undefined;
    this.seek(item, element, reloading.positionMs);
  }

  /**
   * The current item as reported to callers. The position is the element's media clock as is: on
   * iOS it stands still for about 100 ms shortly after a sound starts, and progress bars show that.
   */
  describeHead(channel: Channel, item: Item): AudioInfo {
    const element = item.element;
    const duration = this.durationOf(item);
    const currentTime = this.positionOf(item);
    const { end, start } = this.rangeOf(item);
    const isPaused = channel.paused || (element?.paused ?? true);
    return {
      currentTime,
      duration,
      fileName: item.fileName,
      id: item.id,
      isLoading: (element?.readyState ?? 0) < 3,
      isLooping: item.loop,
      isPaused,
      isPlaying: !isPaused && item.started && !(element?.ended ?? false),
      metadata: item.metadata,
      playbackRate: channel.effectiveRate(),
      progress: end > start ? Math.min(1, Math.max(0, (currentTime - start) / (end - start))) : 0,
      remainingInQueue: Math.max(0, channel.items.length - 1),
      src: item.src,
      volume: channel.effectiveGain(this.masterGain())
    };
  }

  /**
   * Tells progress listeners that the current items' volume or speed changed. The browser reports
   * position changes by itself; this keeps UI state (createChannelStore) right while paused too.
   */
  announceChange(channels: Iterable<Channel>): void {
    for (const channel of channels) {
      if (channel.head) this.emitProgress(channel, channel.head);
    }
  }

  emitProgress(channel: Channel, item: Item): void {
    if (!this.emitter.has('progress', channel.channelNumber)) return;
    this.emitter.emit('progress', channel.channelNumber, this.describeHead(channel, item));
  }

  emitQueueChange(channel: Channel): void {
    // Snapshots are only built for someone: a listener, or the debug log.
    if (!this.config.debug && !this.emitter.has('queuechange', channel.channelNumber)) return;
    this.emitter.emit('queuechange', channel.channelNumber, this.snapshot(channel));
  }

  emitError(
    channel: Channel,
    item: Item,
    errorType: AudioErrorType,
    error: Error,
    remainingInQueue: number
  ): void {
    this.emitter.emit('error', channel.channelNumber, {
      channelNumber: channel.channelNumber,
      error,
      errorType,
      fileName: item.fileName,
      id: item.id,
      metadata: item.metadata,
      remainingInQueue: Math.max(0, remainingInQueue),
      src: item.src,
      timestamp: Date.now()
    });
  }
}

/** Numbers of the channels of a queue that match, in ascending order. */
const channelNumbersWhere = (queue: object, matches: (channel: Channel) => boolean): number[] =>
  [...(queue as QueueEngine).channels.values()]
    .filter(matches)
    .map((channel) => channel.channelNumber)
    .sort((a, b) => a - b);

/**
 * The channels of a queue that something other than the app paused: the browser or OS paused the
 * element (a phone call, unplugged headphones, another app taking over the audio), or a resume
 * never started (see QueueEngine.pauseInterrupted). A channel leaves the list when it resumes,
 * when the app pauses it (pauseChannel, pauseWithFade) and when its queue is cleared. The
 * lock-screen controls use it: their play button also resumes these channels.
 * @param queue - A queue made with createAudioQueue() (queue.ts imports this module, so its
 * AudioQueue type is not named here)
 * @returns Channel numbers in ascending order
 * @internal
 */
export const interruptedChannels = (queue: object): number[] =>
  channelNumbersWhere(queue, (channel) => channel.interrupted);

/**
 * The channels of a queue whose pause is still fading out (pauseWithFade): they sound for a moment
 * longer, but the app has already chosen to pause them. The lock-screen controls use it: their
 * pause button pauses such a channel at once, and their play button leaves it paused.
 * @param queue - A queue made with createAudioQueue()
 * @returns Channel numbers in ascending order
 * @internal
 */
export const fadingOutChannels = (queue: object): number[] =>
  channelNumbersWhere(queue, (channel) => channel.pendingPause);

/**
 * Listens for an event on every channel of a queue, including channels that are first used, or
 * first allowed by a larger `maxChannels`, after the call. Removing a channel's listeners
 * (`off*` without a callback, destroyChannel) leaves this listener in place; destroyAllChannels
 * removes it unless it is marked with keepAcrossReset. For audioq's own optional modules.
 * @param queue - A queue made with createAudioQueue()
 * @param event - Event name
 * @param callback - Listener, called with the event's payload
 * @returns Function that removes this listener
 * @internal
 */
export const onEveryChannel = <K extends keyof QueueEvents>(
  queue: object,
  event: K,
  callback: (payload: QueueEvents[K]) => void
): Unsubscribe => (queue as QueueEngine).emitter.on(event, undefined, callback);
