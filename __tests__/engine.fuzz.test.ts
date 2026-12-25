/**
 * @fileoverview Random-operation runs against the queue engine. The seeds are fixed, so every run
 * makes the same calls. After each call the test checks what no sequence of calls may break: no
 * sound that the queue has lost track of, no released item still queued, no current item left
 * idle, and every handle of a departed item settled. After destroyAllChannels nothing is left at
 * all. Half of the runs also call the API from inside event listeners.
 *
 * @dist-skip White-box test: reads engine and channel fields, which the build renames.
 */
import type { QueueEngine } from '../src/engine';
import {
  clearQueueAfterCurrent,
  clearVolumeDucking,
  createAudioQueue,
  destroyAllChannels,
  destroyChannel,
  onAudioComplete,
  onAudioCue,
  onAudioError,
  onAudioPause,
  onAudioResume,
  onAudioStart,
  onQueueChange,
  pauseChannel,
  pauseWithFade,
  queueAudio,
  removeQueuedItem,
  reorderQueue,
  resumeChannel,
  resumeWithFade,
  seekTo,
  setChannelGap,
  setChannelMuted,
  setChannelPan,
  setChannelVolume,
  setCrossfade,
  setPlaybackRate,
  setRepeatMode,
  setVolumeDucking,
  shuffleQueue,
  stopAllAudioInChannel,
  stopCurrentAudioInChannel,
  swapQueueItems
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { FadeType } from '../src/types';
import type { AudioQueueOptions, QueuedAudio, RepeatMode } from '../src/types';
import {
  DESKTOP_UA,
  FakeAudio,
  IPHONE_UA,
  advance,
  flush,
  installFakeAudio,
  installFakeAudioContext,
  installObjectUrls,
  removeAudioContext,
  setUserAgent
} from './helpers/fake-audio';
import type { PlayBehavior } from './helpers/fake-audio';

const SEEDS = 150;
const STEPS = 120;
const LOAD_TIMEOUT_MS = 3000;

/** A handle from queueAudio and what its promises settled with. */
interface Tracked {
  finished?: string;
  handle: QueuedAudio;
  started?: boolean;
}

/** One run: its queue, its random numbers and what it has seen. */
interface Run {
  channel: () => number;
  pick: <T>(values: readonly T[]) => T;
  problems: string[];
  queue: AudioQueue;
  random: () => number;
  tracked: Tracked[];
}

type Operation = readonly [name: string, run: (run: Run) => unknown];

const ITEM_OPTIONS: readonly AudioQueueOptions[] = [
  {},
  {},
  { addToFront: true },
  { interrupt: true },
  { loop: true },
  { endAt: 3000, startAt: 1000 },
  { endAt: 2000, loop: true },
  { volume: 0.5 },
  { dedupeMs: 500 },
  { cues: [{ startMs: 500 }, { endMs: 2000, startMs: 1000 }] }
];
const PLAY_BEHAVIORS: readonly PlayBehavior[] = [
  'resolve',
  'resolve',
  'resolve',
  'not-allowed',
  'abort',
  'hang',
  'generic-error',
  'throw-sync',
  'not-supported'
];
const REPEAT_MODES: readonly RepeatMode[] = ['off', 'one', 'all'];

/** Elements that still hold a source: released ones have none. */
const liveElements = (): FakeAudio[] => FakeAudio.instances.filter((audio) => audio.src !== '');

const track = (run: Run, queued: Promise<QueuedAudio>): void => {
  void queued.then(
    (handle) => {
      const entry: Tracked = { handle };
      run.tracked.push(entry);
      void handle.finished.then((outcome) => (entry.finished = outcome));
      void handle.started.then((started) => (entry.started = started));
    },
    // Rejected by validation (a full queue): nothing was queued.
    () => undefined
  );
};

/** Calls made on the queue: these may also run from inside an event listener. */
const API_OPERATIONS: readonly Operation[] = [
  [
    'queue a file',
    (run) =>
      track(
        run,
        queueAudio(
          run.queue,
          run.pick(['/a.mp3', '/b.mp3', '/c.mp3']),
          run.channel(),
          run.pick(ITEM_OPTIONS)
        )
      )
  ],
  ['queue a Blob', (run) => track(run, queueAudio(run.queue, new Blob(['x']), run.channel()))],
  ['skip', (run) => stopCurrentAudioInChannel(run.queue, run.channel())],
  ['stop', (run) => stopAllAudioInChannel(run.queue, run.channel())],
  ['pause', (run) => pauseChannel(run.queue, run.channel())],
  ['resume', (run) => resumeChannel(run.queue, run.channel())],
  ['pause with fade', (run) => pauseWithFade(run.queue, FadeType.Linear, run.channel(), 300)],
  ['resume with fade', (run) => resumeWithFade(run.queue, undefined, run.channel(), 300)],
  ['remove', (run) => removeQueuedItem(run.queue, 1, run.channel())],
  ['reorder', (run) => reorderQueue(run.queue, 2, 1, run.channel())],
  ['swap', (run) => swapQueueItems(run.queue, 1, 2, run.channel())],
  ['shuffle', (run) => shuffleQueue(run.queue, run.channel(), run.random)],
  ['clear after current', (run) => clearQueueAfterCurrent(run.queue, run.channel())],
  ['repeat', (run) => setRepeatMode(run.queue, run.channel(), run.pick(REPEAT_MODES))],
  ['gap', (run) => setChannelGap(run.queue, run.channel(), run.pick([0, 0, 200]))],
  ['crossfade', (run) => setCrossfade(run.queue, run.channel(), run.pick([0, 0, 1000]))],
  ['volume', (run) => setChannelVolume(run.queue, run.channel(), run.random(), run.pick([0, 200]))],
  ['mute', (run) => setChannelMuted(run.queue, run.channel(), run.random() < 0.5)],
  [
    'ducking',
    (run) =>
      run.random() < 0.5
        ? setVolumeDucking(run.queue, { duckingVolume: 0.3, priorityChannel: 1, priorityVolume: 1 })
        : clearVolumeDucking(run.queue)
  ],
  ['seek', (run) => seekTo(run.queue, run.channel(), run.random() * 12000)],
  ['speed', (run) => setPlaybackRate(run.queue, run.channel(), run.pick([0.5, 1, 2]))],
  ['pan', (run) => setChannelPan(run.queue, run.channel(), run.random() * 2 - 1)],
  [
    'destroy a channel',
    (run) => (run.random() < 0.2 ? destroyChannel(run.queue, run.channel()) : undefined)
  ]
];

/** What the browser, the user and time do. */
const WORLD_OPERATIONS: readonly Operation[] = [
  [
    'a sound ends',
    (run) => {
      const audio = run.pick(liveElements()) as FakeAudio | undefined;
      if (audio?.paused === false) audio.finish();
    }
  ],
  [
    'a sound fails',
    (run) => {
      const audio = run.pick(liveElements()) as FakeAudio | undefined;
      if (audio && run.random() < 0.3) audio.fail(run.pick([2, 3, 4]));
    }
  ],
  [
    'the OS pauses',
    (run) => {
      const audio = run.pick(liveElements()) as FakeAudio | undefined;
      if (audio?.paused === false && run.random() < 0.3) audio.externalPause();
    }
  ],
  [
    'the OS plays',
    (run) => {
      const audio = run.pick(liveElements()) as FakeAudio | undefined;
      if (audio?.paused === true && run.random() < 0.3) audio.externalPlay();
    }
  ],
  ['time passes', (run) => advance(run.pick([50, 300, 1200, 4000]), 50)],
  [
    'play() behaves differently',
    (run) => (FakeAudio.defaultPlayBehavior = run.pick(PLAY_BEHAVIORS))
  ],
  ['a tap', () => document.dispatchEvent(new Event('mousedown'))],
  // A source that cannot seek (no HTTP Range support, a stream), for a while.
  ['seeking stops or works again', (run) => (FakeAudio.ignoredSeeks = run.pick([0, 0, Infinity]))]
];

const OPERATIONS: readonly Operation[] = [...API_OPERATIONS, ...WORLD_OPERATIONS];

/**
 * What listeners call. Queueing comes up most, as in apps: a playlist that queues the next track
 * when one completes.
 */
const LISTENER_OPERATIONS: readonly Operation[] = [
  ...API_OPERATIONS,
  ...API_OPERATIONS.slice(0, 2),
  ...API_OPERATIONS.slice(0, 2),
  ...API_OPERATIONS.slice(0, 2)
];

/** Whether an error is the API refusing a call (a full queue, an invalid slot), not a defect. */
const isRefusal = (error: unknown): boolean =>
  error instanceof Error && /limit|Invalid|must/.test(error.message);

/** Runs one operation; anything it throws or rejects with, other than a refusal, is a problem. */
const perform = async (run: Run, [name, operation]: Operation, where: string): Promise<void> => {
  const report = (error: unknown): void => {
    if (!isRefusal(error)) run.problems.push(`${where}: "${name}" threw ${String(error)}`);
  };
  try {
    const result = operation(run);
    if (name === 'time passes') await result;
    else if (result instanceof Promise) result.catch(report);
  } catch (error) {
    report(error);
  }
};

/** Makes every event of both channels run a random API call, some of the time. */
const callFromListeners = (run: Run, quiet: () => boolean): void => {
  let inside = false;
  const listener = (): void => {
    if (quiet() || inside || run.random() > 0.3) return;
    inside = true;
    void perform(run, run.pick(LISTENER_OPERATIONS), 'inside a listener');
    inside = false;
  };
  for (const channel of [0, 1]) {
    for (const subscribe of [onAudioStart, onAudioComplete, onAudioError, onAudioCue]) {
      subscribe(run.queue, channel, listener);
    }
    onAudioPause(run.queue, channel, listener);
    onAudioResume(run.queue, channel, listener);
    onQueueChange(run.queue, channel, listener);
  }
};

/** Checks what must hold between any two calls. */
const checkInvariants = (run: Run, where: string): void => {
  const engine = run.queue as unknown as QueueEngine;
  const owned: Set<unknown> = new Set();
  const queuedIds: Set<number> = new Set();
  for (const [number, channel] of engine.channels) {
    channel.items.forEach((item, index) => {
      queuedIds.add(item.id);
      owned.add(item.element);
      if (item.settled) run.problems.push(`${where}: released item still queued on ${number}`);
      if (index > 0 && item.started) run.problems.push(`${where}: a waiting item has started`);
    });
    if (channel.outgoing) {
      queuedIds.add(channel.outgoing.id);
      owned.add(channel.outgoing.element);
    }
    const head = channel.head;
    const waitsForSomething = channel.paused || channel.gapTimer !== undefined;
    if (head && !waitsForSomething && !head.blocked && !head.playRequested) {
      run.problems.push(`${where}: the current item of channel ${number} is idle`);
    }
    if (!head && channel.paused) run.problems.push(`${where}: empty channel ${number} is paused`);
  }
  for (const audio of liveElements()) {
    if (!owned.has(audio)) run.problems.push(`${where}: no item owns the element of ${audio.src}`);
  }
  for (const { finished, handle, started } of run.tracked) {
    if (!queuedIds.has(handle.id) && finished === undefined) {
      run.problems.push(`${where}: item ${handle.id} left the queue but "finished" is pending`);
    }
    if (finished !== undefined && started === undefined) {
      run.problems.push(`${where}: item ${handle.id} finished but "started" is pending`);
    }
  }
};

/** Checks that destroyAllChannels left nothing behind. */
const checkDestroyed = async (
  run: Run,
  urls: ReturnType<typeof installObjectUrls>
): Promise<void> => {
  const engine = run.queue as unknown as QueueEngine;
  if (liveElements().length > 0) run.problems.push('elements are left after destroy');
  if (engine.unlockArmed) run.problems.push('the autoplay unlock is still armed after destroy');
  if (urls.create.mock.calls.length !== urls.revoke.mock.calls.length) {
    run.problems.push('an object URL was not revoked');
  }
  if (run.tracked.some((entry) => entry.finished === undefined)) {
    run.problems.push('a handle is still pending after destroy');
  }
  // A resume whose play() never settled may still be waiting out loadTimeoutMs; nothing else.
  await advance(LOAD_TIMEOUT_MS, 1000);
  if (jest.getTimerCount() > 0) run.problems.push('timers are left after destroy');
  if (liveElements().length > 0) run.problems.push('a sound started after destroy');
};

/** One seeded run; returns what went wrong (nothing, when all is well). */
const runSeed = async (seed: number, iPhone: boolean, reentrant: boolean): Promise<string[]> => {
  installFakeAudio();
  if (seed % 3 === 0) installFakeAudioContext();
  else removeAudioContext();
  setUserAgent(iPhone ? IPHONE_UA : DESKTOP_UA);
  FakeAudio.mediaClock = seed % 2 === 0;
  const urls = installObjectUrls();
  let state = seed;
  const random = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const problems: string[] = [];
  const run: Run = {
    channel: () => Math.floor(random() * 2),
    pick: <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T,
    problems,
    queue: createAudioQueue({
      loadTimeoutMs: LOAD_TIMEOUT_MS,
      logger: {
        error: (...details: unknown[]) => problems.push(`logged an error: ${details.join(' ')}`),
        warn: () => undefined
      },
      prefetchCount: seed % 4 === 0 ? 0 : 1
    }),
    random,
    tracked: []
  };
  let destroying = false;
  if (reentrant) callFromListeners(run, () => destroying);
  for (let step = 0; step < STEPS && problems.length === 0; step++) {
    const operation = run.pick(OPERATIONS);
    const where = `seed ${seed}, step ${step} (${operation[0]})`;
    await perform(run, operation, where);
    await flush(40);
    checkInvariants(run, where);
  }
  if (problems.length > 0) return problems;
  destroying = true;
  await destroyAllChannels(run.queue);
  await flush(40);
  await checkDestroyed(run, urls);
  return problems.map((problem) => `seed ${seed}: ${problem}`);
};

beforeEach(() => jest.useFakeTimers());

afterEach(() => {
  jest.useRealTimers();
  removeAudioContext();
  setUserAgent(DESKTOP_UA);
});

describe('random sequences of calls keep the queue consistent', () => {
  test.each([
    ['on desktop', false, false],
    ['on desktop, with listeners that call the API', false, true],
    ['on an iPhone', true, false],
    ['on an iPhone, with listeners that call the API', true, true]
  ])('%s', async (_name, iPhone, reentrant) => {
    const problems: string[] = [];
    for (let seed = 1; seed <= SEEDS && problems.length === 0; seed++) {
      problems.push(...(await runSeed(seed, iPhone, reentrant)));
    }
    expect(problems).toEqual([]);
  });
});
