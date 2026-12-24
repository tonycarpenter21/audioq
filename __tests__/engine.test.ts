import {
  createAudioQueue,
  pauseChannel,
  pauseWithFade,
  queueAudio,
  resumeChannel,
  stopAllAudioInChannel
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { QueueEngine, interruptedChannels } from '../src/engine';
import { advance, audioAt, dropPlays, flush, installFakeAudio } from './helpers/fake-audio';

describe('QueueEngine', () => {
  test('is the object behind every queue (typed opaquely as AudioQueue)', () => {
    expect(createAudioQueue({ logger: null })).toBeInstanceOf(QueueEngine);
  });

  test('validates configuration on construction', () => {
    expect(() => new QueueEngine({ prefetchCount: -1 })).toThrow(RangeError);
  });
});

describe('interruptedChannels', () => {
  /** A queue with one item playing on each of channels 0, 1 and 2. */
  const threePlaying = async (): Promise<AudioQueue> => {
    const queue = createAudioQueue({ loadTimeoutMs: 1000, logger: null });
    for (const channel of [0, 1, 2]) await queueAudio(queue, '/a.mp3', channel);
    await flush();
    return queue;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    installFakeAudio();
  });

  afterEach(() => jest.useRealTimers());

  test('lists the channels the browser or OS paused, not the ones the app paused', async () => {
    const queue = await threePlaying();
    expect(interruptedChannels(queue)).toEqual([]);
    audioAt(2).externalPause(); // a phone call, unplugged headphones
    audioAt(0).externalPause();
    await pauseChannel(queue, 1);
    expect(interruptedChannels(queue)).toEqual([0, 2]);
  });

  test('lists a channel whose resume never started', async () => {
    const queue = await threePlaying();
    await pauseChannel(queue, 1);
    dropPlays(audioAt(1));
    void resumeChannel(queue, 1);
    await advance(900);
    expect(interruptedChannels(queue)).toEqual([]); // still within loadTimeoutMs
    await advance(200);
    expect(interruptedChannels(queue)).toEqual([1]);
  });

  test('a channel leaves the list when it resumes, is paused by the app, or is cleared', async () => {
    const queue = await threePlaying();
    [0, 1, 2].forEach((channel) => audioAt(channel).externalPause());
    await resumeChannel(queue, 0);
    expect(interruptedChannels(queue)).toEqual([1, 2]);
    await pauseChannel(queue, 1); // already paused: the pause is the app's from here on
    expect(interruptedChannels(queue)).toEqual([2]);
    await stopAllAudioInChannel(queue, 2);
    expect(interruptedChannels(queue)).toEqual([]);
  });

  test("a pause with a fade makes the pause the app's, before and after the OS pauses", async () => {
    const queue = await threePlaying();
    audioAt(0).externalPause();
    await pauseWithFade(queue, undefined, 0, 200); // already paused by the OS
    void pauseWithFade(queue, undefined, 1, 200);
    await advance(50);
    audioAt(1).externalPause(); // while the app's pause is fading out
    expect(interruptedChannels(queue)).toEqual([]);
  });
});
