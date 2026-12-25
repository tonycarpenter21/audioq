import {
  createAudioQueue,
  destroyAllChannels,
  destroyChannel,
  offAudioComplete,
  pauseChannel,
  pauseWithFade,
  queueAudio,
  resumeChannel,
  resumeWithFade,
  setQueueConfig,
  stopAllAudioInChannel
} from '../src/queue';
import type { AudioQueue } from '../src/queue';
import { QueueEngine, fadingOutChannels, interruptedChannels, onEveryChannel } from '../src/engine';
import { keepAcrossReset } from '../src/kept-listeners';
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

describe('fadingOutChannels', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    installFakeAudio();
  });

  afterEach(() => jest.useRealTimers());

  test('lists a channel only while its pause is fading out', async () => {
    const queue = createAudioQueue({ logger: null });
    for (const channel of [0, 1, 2]) await queueAudio(queue, '/a.mp3', channel);
    await flush();
    await pauseChannel(queue, 0); // paused at once: nothing fades
    void pauseWithFade(queue, undefined, 2, 200);
    void pauseWithFade(queue, undefined, 1, 200);
    await advance(50);
    expect(fadingOutChannels(queue)).toEqual([1, 2]);
    void resumeWithFade(queue, undefined, 2); // the fade turns around: the channel plays on
    await advance(20);
    expect(fadingOutChannels(queue)).toEqual([1]);
    await advance(400); // channel 1 is paused
    expect(fadingOutChannels(queue)).toEqual([]);
  });
});

describe('onEveryChannel', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    installFakeAudio();
  });

  afterEach(() => jest.useRealTimers());

  test('hears an event on every channel, also one allowed by a later maxChannels', async () => {
    const queue = createAudioQueue({ logger: null, maxChannels: 2 });
    const started: string[] = [];
    onEveryChannel(queue, 'start', (info) =>
      started.push(`${info.channelNumber}:${info.fileName}`)
    );
    await queueAudio(queue, '/a.mp3', 1);
    setQueueConfig(queue, { maxChannels: 100 });
    await queueAudio(queue, '/b.mp3', 80);
    await flush();
    expect(started).toEqual(['1:a.mp3', '80:b.mp3']);
  });

  test('is removed by its own unsubscribe, not with one channel’s listeners', async () => {
    const queue = createAudioQueue({ logger: null });
    const completed = jest.fn();
    const unsubscribe = onEveryChannel(queue, 'complete', completed);
    await queueAudio(queue, '/a.mp3', 0);
    await queueAudio(queue, '/b.mp3', 1);
    await flush();
    offAudioComplete(queue, 0);
    await destroyChannel(queue, 0);
    expect(completed).toHaveBeenCalledTimes(1);
    unsubscribe();
    await destroyChannel(queue, 1);
    expect(completed).toHaveBeenCalledTimes(1);
  });

  test('survives destroyAllChannels only when marked to be kept', async () => {
    const queue = createAudioQueue({ logger: null });
    const kept = keepAcrossReset(jest.fn());
    const plain = jest.fn();
    onEveryChannel(queue, 'start', kept);
    onEveryChannel(queue, 'start', plain);
    await destroyAllChannels(queue);
    await queueAudio(queue, '/a.mp3', 3);
    await flush();
    expect(kept).toHaveBeenCalledTimes(1);
    expect(plain).not.toHaveBeenCalled();
  });
});
