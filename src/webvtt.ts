/**
 * @fileoverview WebVTT caption files to cues. A standalone helper, so apps that do not use it do
 * not ship it.
 */

import type { AudioCue } from './types.js';

const TIMING =
  /^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/;

/**
 * Converts a WebVTT timestamp (`mm:ss.ttt` or `hh:mm:ss.ttt`) to milliseconds.
 * @param timestamp - Timestamp text
 * @returns Milliseconds
 */
export const parseVttTimestamp = (timestamp: string): number => {
  const [clock = '', fraction = '0'] = timestamp.replace(',', '.').split('.');
  const parts = clock.split(':').map(Number);
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return seconds * 1000 + Number(fraction.padEnd(3, '0').slice(0, 3));
};

/**
 * Splits a file into blocks the way browsers do. A blank line ends a block, and so does a timing
 * line (one containing `-->`) unless it is the block's first line or follows the cue identifier
 * on the first line: a cue right after another, without a blank line between them, is its own
 * block. In the header (the block that starts the file with `WEBVTT`) any timing line starts a
 * block, so a cue directly under the header is not part of it.
 */
const splitBlocks = (lines: readonly string[]): string[][] => {
  const blocks: string[][] = [];
  let block: string[] = [];
  let inHeader = /^\uFEFF?WEBVTT/.test(lines[0] ?? '');
  const close = (): void => {
    if (block.length > 0) blocks.push(block);
    block = [];
    inHeader = false;
  };
  for (const line of lines) {
    const afterIdentifier = block.length === 1 && block[0]?.includes('-->') === false;
    const continues = !inHeader && (block.length === 0 || afterIdentifier);
    if (line.length === 0 || (line.includes('-->') && !continues)) close();
    if (line.length > 0) block.push(line);
  }
  close();
  return blocks;
};

/**
 * Parses a WebVTT caption file into cues for the `cues` option, accepting what browsers accept.
 * Each caption becomes a ranged cue with its text (lines joined with a newline) and, when the
 * caption has an identifier, that identifier as `data`. NOTE, STYLE and REGION blocks, the header
 * and cue settings are ignored. The text is kept as written, like `VTTCue.text`: tags such as
 * `<v Ana>` or `<i>` and entities such as `&amp;` are not interpreted or removed, so show it as
 * plain text or convert it first (it is not safe to insert as HTML).
 * @param text - Contents of a .vtt file
 * @returns Cues in file order
 * @example
 * ```typescript
 * const vtt = await (await fetch('/captions/intro.vtt')).text();
 * await queueAudio('/voice/intro.mp3', 1, { cues: parseWebVtt(vtt) });
 * ```
 */
export const parseWebVtt = (text: string): AudioCue[] => {
  const cues: AudioCue[] = [];
  for (const lines of splitBlocks(text.replace(/\r\n?/g, '\n').split('\n'))) {
    // A cue's timing line is its first line, or its second after an identifier. Any other block
    // (a comment, a style sheet, a region, the header) is skipped.
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    const [, start, end] = TIMING.exec(lines[timingIndex] ?? '') ?? [];
    if (start === undefined || end === undefined) continue;
    const startMs = parseVttTimestamp(start);
    const endMs = parseVttTimestamp(end);
    if (!(endMs > startMs)) continue;
    const cue: AudioCue = { endMs, startMs, text: lines.slice(timingIndex + 1).join('\n') };
    if (timingIndex > 0) cue.data = lines[timingIndex - 1];
    cues.push(cue);
  }
  return cues;
};
