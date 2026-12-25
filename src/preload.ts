/**
 * @fileoverview Preloading: downloads files into memory so queued items start instantly, work
 * offline and can seek without the server's Range support.
 */

import type { AudioQueue } from './queue.js';
import { getQueueConfig } from './queue.js';
import { getDefaultAudioQueue } from './default-queue.js';
import { resolveUrl, toError } from './media.js';
import { forgetMemory, memoryOf, peekMemory } from './memory.js';
import type { PreloadResult } from './types.js';

const list = (sources: string | readonly string[]): readonly string[] =>
  typeof sources === 'string' ? [sources] : sources;

const urlOf = (source: string): string => resolveUrl(source.trim());

/**
 * Media types by file extension, for servers that send a generic Content-Type. A Map with string
 * keys, because the build renames identifier-like object keys.
 */
const MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ['aac', 'audio/aac'],
  ['flac', 'audio/flac'],
  ['m4a', 'audio/mp4'],
  ['mp3', 'audio/mpeg'],
  ['mp4', 'audio/mp4'],
  ['oga', 'audio/ogg'],
  ['ogg', 'audio/ogg'],
  ['opus', 'audio/ogg'],
  ['wav', 'audio/wav'],
  ['weba', 'audio/webm'],
  ['webm', 'audio/webm']
]);

/**
 * Gives a downloaded file an audio media type when the server did not (Safari may refuse to play
 * a blob: URL typed application/octet-stream).
 * @param blob - Downloaded file
 * @param url - Its URL
 * @returns The blob, retyped from the extension when needed
 */
export const withMediaType = (blob: Blob, url: string): Blob => {
  if (/^(audio|video)\//.test(blob.type)) return blob;
  const extension = /\.([a-z\d]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase();
  const type = extension === undefined ? undefined : MEDIA_TYPES.get(extension);
  return type === undefined ? blob : new Blob([blob], { type });
};

/** Fetches a file as a Blob, giving up after `timeoutMs` (0 never gives up). */
const download = (url: string, timeoutMs: number): Promise<Blob> => {
  if (typeof fetch === 'undefined') {
    return Promise.reject(new Error('preloadAudio needs fetch (run it in a browser)'));
  }
  const controller = typeof AbortController === 'undefined' ? undefined : new AbortController();
  const timer =
    controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  return fetch(url, controller ? { signal: controller.signal } : {})
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} loading ${url}`);
      return response.blob();
    })
    .then((blob) => withMediaType(blob, url))
    .finally(() => clearTimeout(timer));
};

const failed = (src: string, error: Error): PreloadResult => ({ bytes: 0, error, ok: false, src });

/** Downloads one file into a queue's memory; never rejects. Concurrent calls share a download. */
const preloadOne = (queue: AudioQueue, source: string): Promise<PreloadResult> => {
  // An empty URL would resolve to the page itself.
  if (source.trim().length === 0) {
    return Promise.resolve(failed('', new TypeError('source must be a non-empty URL string')));
  }
  const url = urlOf(source);
  const memory = memoryOf(queue);
  const cached = memory.files.get(url);
  if (cached) return Promise.resolve({ bytes: cached.size, ok: true, src: url });
  const running = memory.downloads.get(url);
  if (running) return running;
  // Released (or the queue destroyed) while downloading: the download is no longer the current one.
  const isCurrent = (): boolean => peekMemory(queue)?.downloads.get(url) === attempt;
  const attempt: Promise<PreloadResult> = download(url, getQueueConfig(queue).loadTimeoutMs).then(
    (blob) => {
      if (!isCurrent()) return failed(url, new Error(`${url} was released while downloading`));
      memory.downloads.delete(url);
      memory.files.set(url, blob);
      return { bytes: blob.size, ok: true, src: url };
    },
    (error: unknown) => {
      if (isCurrent()) memory.downloads.delete(url);
      return failed(url, toError(error, 'Preload failed'));
    }
  );
  memory.downloads.set(url, attempt);
  return attempt;
};

/**
 * Downloads files into memory so they start instantly and keep working offline. Items queued
 * with a preloaded URL play from memory (also making `startAt` and sprites independent of the
 * server's Range support). Files from another origin need CORS headers; downloads time out after
 * `loadTimeoutMs`. Never rejects: check each result's `ok`, which is false when the download
 * failed, the URL is empty, or the file was released (or the queue destroyed) before it arrived.
 * A file that failed still plays from the network.
 * @param sources - URL or URLs
 * @param queue - Queue the files are for (defaults to the default queue)
 * @returns One result per URL, in order
 * @example
 * ```ts
 * const results = await preloadAudio(['/sfx/coin.mp3', '/sfx/jump.mp3']);
 * results.filter((result) => !result.ok).forEach((result) => console.warn(result.error));
 * ```
 */
export const preloadAudio = (
  sources: string | readonly string[],
  queue: AudioQueue = getDefaultAudioQueue()
): Promise<PreloadResult[]> =>
  Promise.all(list(sources).map((source) => preloadOne(queue, source)));

/**
 * Whether a URL is preloaded (and not released).
 * @param source - URL
 * @param queue - Queue (defaults to the default queue)
 * @returns True when the file is in memory
 */
export const isAudioPreloaded = (
  source: string,
  queue: AudioQueue = getDefaultAudioQueue()
): boolean => peekMemory(queue)?.files.has(urlOf(source)) === true;

/**
 * Frees preloaded files (every one without `sources`) and stops keeping downloads that are still
 * running. Sounds already queued keep playing. `destroyAllChannels()` also frees everything.
 * @param sources - URL or URLs to release
 * @param queue - Queue (defaults to the default queue)
 */
export const releasePreloadedAudio = (
  sources?: string | readonly string[],
  queue: AudioQueue = getDefaultAudioQueue()
): void => {
  if (sources === undefined) {
    forgetMemory(queue);
    return;
  }
  const memory = peekMemory(queue);
  for (const source of list(sources)) {
    memory?.files.delete(urlOf(source));
    memory?.downloads.delete(urlOf(source));
  }
};
