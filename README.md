# audioq

Queue audio files on independent channels in the browser: play them in order, pause and resume
with fades, duck background audio under a voice-over, and react to events. Playlists, audio
sprites, captions, crossfades, preloading, lock-screen controls and visualizer data are built in,
and it handles autoplay blocking and iOS quirks for you. Zero dependencies, about 15 KB minified
and gzipped (9 KB for `queueAudio` alone), TypeScript types included.

- 🎵 [Demo](https://tonycarpenter21.github.io/audio-queue-demo/queue-management)
- 📚 [Docs](https://tonycarpenter21.github.io/audio-queue-docs/) (also as
  [llms.txt](https://tonycarpenter21.github.io/audio-queue-docs/llms.txt) for AI assistants)
- 📦 [npm](https://www.npmjs.com/package/audioq)
- Upgrading from 2.x? See [MIGRATION.md](MIGRATION.md).

```bash
npm install audioq
```

## Quick start

```ts
import { queueAudio, onAudioComplete } from 'audioq';

await queueAudio('/sfx/hello.mp3'); // plays now
await queueAudio('/sfx/world.mp3'); // plays after hello.mp3

onAudioComplete(0, (info) => console.log(`${info.fileName} finished (${info.reason})`));
```

Each **channel** (0-63) has its own queue, volume, pause state and events, so sound effects, music
and voice can play at the same time without interrupting each other. Channel 0 is the default.

```ts
await queueAudio('/music/theme.mp3', 1, { loop: true, volume: 0.4 }); // music on channel 1
await queueAudio('/sfx/coin.mp3', 2); // effects on channel 2
```

## Two ways to use it

The top-level functions (`queueAudio`, `pauseChannel`, ...) share one default queue, created the
first time you use it. For more than one independent player, custom settings, or isolated tests,
create your own queues with `createAudioQueue` and use the functions of `audioq/queue`: the same
names, with the queue as the first argument.

```ts
import { getDefaultAudioQueue } from 'audioq';
import { createAudioQueue, queueAudio, setQueueConfig } from 'audioq/queue';

const sfx = createAudioQueue({ defaultMaxQueueSize: 5, dropOldestWhenFull: true });
await queueAudio(sfx, '/sfx/laser.mp3');

const same = getDefaultAudioQueue(); // the queue behind the top-level functions
setQueueConfig(same, { loadTimeoutMs: 10000 });
```

A queue is an opaque value: it has no methods, so your bundler drops every function you don't
import (`queueAudio` with a queue of your own is about 9 KB minified and gzipped).

Importing audioq has no side effects, so it is safe in server-side rendering (Next.js, Nuxt,
SvelteKit). Audio only starts when you call `queueAudio` in the browser.

## Queueing

`queueAudio(source, channel?, options?)` accepts relative and absolute URLs, `blob:` URLs,
`data:` URIs, and `Blob`/`File` objects (object URLs are created and revoked for you). It
resolves as soon as the item is queued and returns a handle:

```ts
const item = await queueAudio('/voice/intro.mp3');
const didStart = await item.started; // true once playback starts, false if it never does
const outcome = await item.finished; // 'ended' | 'stopped' | 'error' | 'removed' | 'skipped'
console.log(item.id, item.src, item.channelNumber, didStart, outcome);
```

Options (`AudioQueueOptions`):

| Option         | Description                                                                      |
| -------------- | -------------------------------------------------------------------------------- |
| `addToFront`   | Play right after the current item instead of at the end.                         |
| `interrupt`    | Stop the current item and clear the channel, then play this one now.             |
| `dedupeMs`     | Ignore the call if the same source was queued on the channel this recently.      |
| `metadata`     | Your data (`title`, `artist`, `artwork`, ids...), returned with every event.     |
| `loop`         | Repeat until stopped.                                                            |
| `volume`       | Item volume (0-1), multiplied with the channel and global volume.                |
| `playbackRate` | Item speed (0.25-4, pitch preserved), multiplied with the channel speed.         |
| `startAt`      | Start this many milliseconds into the file (resume where the listener left off). |
| `maxQueueSize` | Queue limit for this call only.                                                  |
| `crossOrigin`  | `'anonymous'` or `'use-credentials'` for CORS-enabled files (see iOS).           |

```ts
await queueAudioPriority('/sfx/alert.mp3'); // same as { addToFront: true }
await stopCurrentAudioInChannel(); // skip to the next item
await stopAllAudioInChannel(1); // stop channel 1 and clear its queue
await stopAllAudio(); // stop everything
await destroyChannel(2); // stop channel 2 and forget its listeners and settings
await destroyAllChannels(); // reset the queue completely (lock-screen controls and stores stay)
```

### Queue limits

```ts
setQueueConfig({ defaultMaxQueueSize: 20 }); // every channel
setChannelQueueLimit(2, 3); // channel 2 only
setQueueConfig({ dropOldestWhenFull: true }); // drop the oldest waiting item instead of throwing
console.log(getQueueConfig().defaultMaxQueueSize);
```

When a channel is full, `queueAudio` rejects, unless `dropOldestWhenFull` is set. The playing item
is never dropped.

### Rearranging a queue

Index 0 is the playing item. Waiting items start at index 1.

```ts
await reorderQueue(3, 1); // move item 3 so it plays next
await swapQueueItems(1, 2);
await removeQueuedItem(2);
await clearQueueAfterCurrent(); // let the current item finish, drop the rest
console.log(getQueueLength(), getQueueItemInfo(1)?.fileName);
```

These return `{ success, error?, updatedQueue? }` instead of throwing.

### Recipes

Notification sounds that may fire in bursts: play each one at most once per second.

```ts
await queueAudio('/sfx/message.mp3', 3, { dedupeMs: 1000 });
```

Voice assistants and text-to-speech: queue each generated clip as it arrives, and cut the speech
off when the user starts talking.

```ts
const speak = async (text: string): Promise<void> => {
  const clip = await (await fetch(`/api/tts?text=${encodeURIComponent(text)}`)).blob();
  await queueAudio(clip, 1, { metadata: { text } });
};
await speak('Hello!');
await queueAudio('/sfx/listening.mp3', 1, { interrupt: true }); // barge-in
```

Podcasts and audiobooks: resume where the listener stopped, at their preferred speed.

```ts
await queueAudio('/episodes/42.mp3', 0, { startAt: 754000, metadata: { title: 'Episode 42' } });
setPlaybackRate(0, 1.5);
seekBy(0, -15000); // back 15 seconds
seekTo(0, 60000); // jump to 1:00
```

`startAt` is only where playback begins: the listener can seek back before it.

Sleep timer and scheduled playback need no API: use a timer.

```ts
setTimeout(() => void pauseAllWithFade(FadeType.Gentle, 3000), 30 * 60 * 1000);
setTimeout(() => void queueAudio('/sfx/reminder.mp3'), 5 * 60 * 1000);
```

## Playlists

```ts
setRepeatMode(0, 'all'); // 'off' | 'one' | 'all'
console.log(getRepeatMode(0));
await shuffleQueue(0); // shuffle the waiting items; the current one keeps playing
setChannelGap(0, 1500); // 1.5 seconds of silence between items
console.log(getChannelGap(0), getPlaybackRate(0), PLAYBACK_RATE_RANGE);

for (const entry of getHistory(0)) {
  console.log(entry.fileName, entry.reason, entry.playedMs); // what played, and how much of it
}
clearHistory(0);
```

`'one'` replays the current item, `'all'` moves each item that ends or is skipped
(`stopCurrentAudioInChannel`, the lock screen's next button) to the end of the queue so the whole
queue repeats; an item that fails leaves the rotation, and stopping the channel clears it. History
keeps the last `historySize` items per channel (20 by default). `playedMs` is the audio that was
heard, in milliseconds of the file, not the position reached: `startAt` and seeks are not counted,
and every pass of a loop is.

## Sprites, cues and crossfades

**Audio sprites** put many short sounds in one file: one download for every sound effect.
`endAt` (with `startAt`) plays one segment of any file; `defineSprite` names the segments.

```ts
const sfx = defineSprite('/sfx/sprite.mp3', {
  coin: [0, 300],
  engine: { endMs: 4000, loop: true, startMs: 1000 },
  jump: [400, 900]
});
await sfx.play('coin', 2, { interrupt: true }); // rapid sounds cut each other off
await sfx.play('engine', 3); // loops its segment until stopped
await queueAudio('/voice/all-lines.mp3', 1, { endAt: 4200, startAt: 3000 });
```

An item with `endAt` is a segment: `seekTo` and `seekBy` stay between its `startAt` and `endAt`
(so `seekTo(channel, 0)` restarts it at its own start), and `progress` runs from 0 at `startAt` to
1 at `endAt`. `currentTime` and `duration` stay positions in the file, like `startAt`, `endAt`,
cue times and the position you pass to `seekTo`.

**Cues** fire events at moments in a track: captions, karaoke lyrics, lip-sync, or visuals. A cue
with `endMs` fires when playback enters it (`active: true`) and leaves it (`active: false`); a
cue without `endMs` fires once. Cues fire on time (not just when the browser reports progress),
and follow seeks: seeking onto a point cue, forward or back, fires it. Point cues before `startAt`
do not fire when playback starts there.

```ts
onAudioCue(1, ({ active, cue }) => {
  console.log(active ? `show: ${cue.text}` : 'hide caption');
});
await queueAudio('/voice/intro.mp3', 1, {
  cues: [
    { endMs: 2400, startMs: 0, text: 'Welcome back!' },
    { data: { animation: 'wave' }, startMs: 2600 }
  ]
});
offAudioCue(1);
```

Captions you already have as a WebVTT file convert to cues with `parseWebVtt`
(`parseVttTimestamp` converts a single timestamp):

```ts
const vtt = await (await fetch('/captions/intro.vtt')).text();
await queueAudio('/voice/intro.mp3', 1, { cues: parseWebVtt(vtt) });
console.log(parseVttTimestamp('01:02.500')); // 62500
```

`parseWebVtt` reads the files browsers read (cues with or without identifiers or blank lines
between them; comments, styles, regions and cue settings are skipped). Cue text is kept as
written, like `VTTCue.text`: tags such as `<v Ana>` and entities such as `&amp;` are not
interpreted, so show it as text or convert it yourself rather than inserting it as HTML.

**Crossfade** overlaps consecutive items: near the end of each item the next starts and fades in
while the current one fades out (at most half of an item's length). iOS ignores element volume,
so there a crossfade needs Web Audio: with `webAudio` `'auto'` (the default) or `'off'`, the next
item starts when the current one ends; `setChannelWebAudio(channel, 'force')` crossfades on iOS
too, at the cost of silence while the phone is locked.

```ts
setCrossfade(0, 3000);
console.log(getCrossfade(0)); // 3000
```

## Lock screen and media controls

`connectMediaSession` shows a channel's current item on the lock screen, in media notifications
and in the browser's media hub, using the item's `metadata` (title, artist, album, artwork), and
wires up their play, pause, stop, next, previous and seek buttons. It is a separate function, so
apps that do not use it do not ship it.

The operating system shows one set of controls for all of a page's audio, so the controls act
on the whole queue. The connected channel (`channel`, 0 by default) is the one shown first:

- **Pause** pauses every channel.
- **Play** resumes the channels the controls paused, and the channels the browser or operating
  system paused (a phone call, unplugged headphones) or whose resume never started. Channels your
  app paused stay paused. When there is no such channel, play resumes the connected channel.
- **Stop** clears the connected channel's queue and pauses the other channels, as pause does.
- **Seek, next and previous** act on the connected channel.
- **The item shown** is the connected channel's while that channel plays. Otherwise it is the
  item of a channel that plays (the lowest-numbered one), otherwise the connected channel's paused
  item, otherwise the item of a channel that play would resume.
- **The state shown** is "playing" while any channel plays: a channel that has an item and is not
  paused, also while it loads, waits between two items or is resuming. It is "paused" while an
  item is shown and nothing plays, and "none" when no item is shown: every channel is empty, or
  the connected channel is empty and your app paused the others itself.

The position is shown for an item with a known length (not for a live stream). An item whose
artwork address the browser rejects is shown without artwork.

A page has one media session, so one connection is live at a time: connecting again, for another
channel or another queue, replaces the earlier connection, and the earlier connection's
disconnect function then does nothing. A `channel` the queue does not have throws a `RangeError`
(where the browser has the Media Session API; elsewhere connecting does nothing).

```ts
const disconnect = connectMediaSession({ channel: 0, seekOffsetMs: 15000 });
await queueAudio('/episodes/42.mp3', 0, {
  metadata: {
    artist: 'My Podcast',
    artwork: [{ sizes: '512x512', src: '/art/42.png', type: 'image/png' }],
    title: 'Episode 42'
  }
});
disconnect(); // when the player unmounts
```

## Pause, resume and fades

```ts
await pauseChannel(0);
await resumeChannel(0);
await togglePauseChannel(0);
await pauseAllChannels();
await resumeAllChannels();
await togglePauseAllChannels();
console.log(isChannelPaused(0), getAllChannelsPauseState());

await pauseWithFade(FadeType.Gentle, 0); // fade out over 800ms, then pause
await resumeWithFade(); // fade back in with the matching curve
await pauseWithFade(FadeType.Dramatic, 1, 1500); // custom duration
await togglePauseWithFade(FadeType.Linear, 0);
await pauseAllWithFade(FadeType.Gentle);
await resumeAllWithFade();
await togglePauseAllWithFade();
console.log(getFadeConfig(FadeType.Dramatic).duration);
```

Calling a resume while a fade-out is still running cancels the pause and fades back in from where
the fade-out got to; a fade that starts part-way takes the matching share of its length. If the
sound ends while it is fading out, the channel still pauses: the next item waits until you resume.

When the operating system pauses audio (a phone call, unplugged headphones, the lock screen or
Control Center), audioq notices: the channel reports as paused and `onAudioPause` fires, and a
play from the lock screen fires `onAudioResume`. Set `pauseWhenHidden: true` to pause playing
channels while the page is hidden and resume them when it is visible again; a channel paused
while hidden (by your app or the lock screen), or whose pause was fading out, stays paused.

A resume does not always start: the network may be gone, and iOS can drop a `play()` made while
the page is in the background (a lock-screen press that reaches the page as it wakes). A resume
that has not started playing after `loadTimeoutMs` is paused again: the channel reports paused
and `onAudioPause` fires, so the next resume works. A resume made while the page is hidden is
also tried again once the page is visible, unless it played or your app paused the channel in
the meantime. Every kind of resume behaves this way, with or without a fade.

## Volume

Output volume is **channel volume × item volume × global volume × ducking × fade**. Each part is
independent, so setting one never overwrites another.

```ts
await setChannelVolume(1, 0.5); // instant
await setChannelVolume(1, 0.2, 500, EasingType.EaseOut); // over 500ms
await transitionVolume(1, 0.8, 300); // same as setChannelVolume with a duration
cancelVolumeTransition(1);
cancelAllVolumeTransitions();
await setAllChannelsVolume(0.7);
await setGlobalVolume(0.5); // master volume
console.log(getChannelVolume(1), getAllChannelsVolume(), getGlobalVolume());
```

A volume transition waits while its channel is paused and continues on resume, so a fade-out is
not used up during a pause.

Muting keeps every volume, so unmuting restores the mix exactly. Audio keeps playing.

```ts
setMuted(!isMuted()); // a mute button
setChannelMuted(0, true); // just the music
console.log(isChannelMuted(0));
```

### Stereo panning

```ts
setChannelPan(1, -0.8); // footsteps on the left (-1 left, 0 center, 1 right)
console.log(getChannelPan(1));
```

Panning routes the channel through Web Audio, so it works for same-origin, preloaded or CORS
(`crossOrigin: 'anonymous'`) audio. Other audio plays centered, with a warning.

### Visualizers

`getChannelAnalyzer(channel)` returns the browser's own `AnalyserNode` for a channel, measuring
what it plays (after volume, fades and panning):

```ts
const analyzer = getChannelAnalyzer(0);
const bins = new Uint8Array(analyzer?.frequencyBinCount ?? 0);
const draw = (): void => {
  analyzer?.getByteFrequencyData(bins); // 0-255 per frequency band; draw bars from it
  requestAnimationFrame(draw);
};
draw();
```

Like panning it uses Web Audio, so it measures same-origin, preloaded or CORS audio.

### Ducking

Lower every other channel while a priority channel (for example voice) has audio queued. Channels
that start while ducking is active are ducked too.

```ts
setVolumeDucking({
  duckingVolume: 0.2, // other channels drop to 20%
  priorityChannel: 1,
  priorityVolume: 1,
  duckTransitionDuration: 200,
  restoreTransitionDuration: 400
});
clearVolumeDucking();
```

## Events

Every `on*` function returns an unsubscribe function, which removes only that listener (ideal for
React effects). `off*(channel)` removes every listener of that kind on a channel, and
`off*(channel, callback)` removes one. `onAudioProgress` reports the position as it moves, and
also fires when the current item's volume, muting or speed changes. Skipping or interrupting on a
paused channel plays the next item and fires `onAudioResume` for it; a paused channel that is
stopped or runs out of items fires `onAudioComplete` only.

```ts
const offStart = onAudioStart(0, (info) => console.log('started', info.fileName, info.duration));
const offComplete = onAudioComplete(0, (info) => console.log(info.reason, info.remainingInQueue));
const offProgress = onAudioProgress(0, (info) => console.log(info.progress, info.currentTime));
const offQueue = onQueueChange(0, (snapshot) => console.log(snapshot.items.length));
const offPause = onAudioPause(0, (channel, info) => console.log('paused', channel, info.fileName));
const offResume = onAudioResume(0, (channel, info) => console.log('resumed', channel, info.src));
const offError = onAudioError(0, (error) => console.warn(error.errorType, error.error.message));

[offStart, offComplete, offProgress, offQueue, offPause, offResume, offError].forEach((off) =>
  off()
);

offAudioStart(0);
offAudioComplete(0);
offAudioProgress(0);
offQueueChange(0);
offAudioPause(0);
offAudioResume(0);
offAudioError(0);
```

React example:

<!-- validate:skip -->

```ts
useEffect(() => onAudioProgress(0, (info) => setProgress(info.progress)), []);
```

File names in event payloads are plain text (`rock & roll.mp3`). Frameworks escape them for you;
escape them yourself if you insert them with `innerHTML`.

## Reading state

```ts
const info = getCurrentAudioInfo(0); // null when nothing is queued
if (info) console.log(info.fileName, info.progress, info.isPlaying, info.volume);

const snapshot = getQueueSnapshot(0); // null for a channel that was never used
console.log(snapshot?.items.map((item) => item.fileName));
console.log(getAllChannelsInfo());
console.log(extractFileName('https://cdn.example.com/a%20b.mp3')); // 'a b.mp3'
```

### UI frameworks

`createChannelStore` turns a channel into a store with `subscribe` and `getSnapshot`. It works
with React's `useSyncExternalStore`, is a Svelte store as is, and fits Vue or Solid in two lines.
It only listens while subscribed and only reports visible changes (volume, muting and speed
included, while paused too). It keeps working through `destroyAllChannels()`.

```tsx
const music = createChannelStore(0); // once, outside components

function NowPlaying() {
  const { current, isPaused, items } = useSyncExternalStore(music.subscribe, music.getSnapshot);
  return (
    <p>
      {current ? `${current.fileName} ${isPaused ? '(paused)' : ''}` : 'Nothing playing'} ·{' '}
      {items.length} queued
    </p>
  );
}
```

```svelte
<p>{$music.current?.fileName ?? 'Nothing playing'}</p>
```

## Preloading

`preloadAudio` downloads files into memory, so they start instantly, keep working offline and
seek without the server's Range support (handy for sprites). Items queued with a preloaded URL
play from memory automatically. It never rejects; each result's `ok` says whether the file is in
memory (false too for a file released, or a queue destroyed, before the download arrived), and a
file that failed still plays from the network.

```ts
const results = await preloadAudio(['/sfx/sprite.mp3', '/music/level-1.mp3']);
console.log(
  results.every((result) => result.ok),
  isAudioPreloaded('/sfx/sprite.mp3')
);
await queueAudio('/sfx/sprite.mp3'); // plays from memory
releasePreloadedAudio('/music/level-1.mp3'); // free memory; playing sounds keep playing
```

Files from another origin need CORS headers. Downloads time out after `loadTimeoutMs`. For a queue
made with `createAudioQueue`, pass it last: `preloadAudio(urls, queue)`, as with
`createChannelStore(channel, queue)` and `defineSprite(src, map, queue)`.
Preloaded CDN files can also be routed through Web Audio on iOS, so their volume works there.

## Errors

A file that fails to load or play is reported through `onAudioError` and skipped; the next item
plays. A failing item that is still waiting is removed without disturbing the one playing.
`AudioErrorType` tells you what happened:

| Type              | Meaning                                                             |
| ----------------- | ------------------------------------------------------------------- |
| `AutoplayBlocked` | The browser needs a user interaction first. The item is **kept**.   |
| `Network`         | The file could not be downloaded.                                   |
| `Decode`          | The file is corrupt.                                                |
| `Unsupported`     | The browser cannot play this format or source.                      |
| `Timeout`         | The file did not start within `loadTimeoutMs` (default 15 seconds). |
| `Abort`           | The browser aborted loading.                                        |
| `Unknown`         | Anything else.                                                      |

Want retries? Re-queue from the error listener:

```ts
onAudioError(0, (error) => {
  if (error.errorType === AudioErrorType.Network) void queueAudio(error.src, error.channelNumber);
});
```

### Autoplay

Browsers block audio until the user has interacted with the page. audioq keeps blocked items in
the queue and starts them on the next click, tap or key press. To start them from your own button
handler instead:

```ts
button.addEventListener('click', () => unlockAudio());
```

`resumeChannel` (and the lock-screen play button, for the connected channel) tries a blocked item
again as well. A resume the browser refuses for the same reason (one made by a timer, for example)
reports `AutoplayBlocked` and leaves the channel paused, so the next resume starts it.

## iOS and Web Audio

iOS ignores `HTMLAudioElement.volume`, so volume, fades and ducking there need the Web Audio API.
With `webAudio: 'auto'` (the default) audioq routes a sound through it only while its volume is
between silent and full, or when its channel is panned or analyzed. Audio at full volume stays
native, because on iOS routed audio loses lock-screen and background playback. iOS also does not
resume a paused element cleanly (it skips ahead, or replays buffered audio when routed), so on iOS
audioq resumes by reloading the element and seeking back to where it was paused. Muting uses the
element's `muted` flag, which iOS honors. Upcoming items are not preloaded on iOS (`prefetchCount`
is ignored there): an element that loads in the background while another one plays can report that
it is playing and never advance, so each item's element is created when its turn comes.
Cross-origin files are only routed if you queue them with `crossOrigin: 'anonymous'` and the
server sends CORS headers; otherwise they play at full volume rather than silently.

```ts
setQueueConfig({ webAudio: 'off' }); // never use Web Audio
setQueueConfig({ webAudio: 'force' }); // use it everywhere
console.log(getWebAudioSupport().reason, isIOSDevice(), isWebAudioSupported());
```

On iOS, routing a sound that is already playing stalls it for a few hundred milliseconds, so in
`'auto'` mode the first fade or volume change on a playing sound starts with a brief gap. Choose
per channel instead, by kind of sound: `'force'` for sound effects (smooth fades, but silent while
the phone is locked), `'off'` for music and podcasts (always keeps playing on the lock screen, but
volume and fades are ignored on iOS).

```ts
setChannelWebAudio(0, 'force'); // sound effects
setChannelWebAudio(1, 'off'); // music
console.log(getChannelWebAudio(0)); // 'force'
setChannelWebAudio(0); // follow setQueueConfig({ webAudio }) again
```

All Web Audio routing shares one `AudioContext`, closed by `destroyAllChannels()`.

## Configuration

`createAudioQueue(config)` and `setQueueConfig(config)` accept:

| Option                | Default   | Description                                                                                                           |
| --------------------- | --------- | --------------------------------------------------------------------------------------------------------------------- |
| `debug`               | `false`   | Log every event (except progress) via `logger.debug`.                                                                 |
| `defaultMaxQueueSize` | unlimited | Items per channel, including the playing one.                                                                         |
| `dropOldestWhenFull`  | `false`   | Drop the oldest waiting item instead of rejecting a new one.                                                          |
| `historySize`         | `20`      | Finished items remembered per channel for `getHistory`.                                                               |
| `loadTimeoutMs`       | `15000`   | Skip an item that has not started after this long, and pause a resume that has not started by then (0 disables both). |
| `logger`              | `console` | Where warnings go; `null` silences the library.                                                                       |
| `maxChannels`         | `64`      | Number of channels (`MAX_CHANNELS`).                                                                                  |
| `pauseWhenHidden`     | `false`   | Pause while the page is hidden, resume when visible (or when the option is switched off).                             |
| `prefetchCount`       | `1`       | Waiting items to preload ahead of the current one (not on iOS).                                                       |
| `showQueueWarnings`   | `true`    | Warn when a queue limit is reached.                                                                                   |
| `webAudio`            | `'auto'`  | `'auto'`, `'force'` or `'off'` (see iOS).                                                                             |

### Debugging

When a sound does not play, turn on the debug log: every event (queued, started, paused,
failed, completed and why, cues) is logged with its channel and payload.

```ts
setQueueConfig({ debug: true });
// audioq [channel 0] queuechange { items: [...], totalItems: 1, ... }
// audioq [channel 0] error { errorType: 'autoplay-blocked', ... }
```

## Browser support

Browsers from 2020 onwards (ES2020 and `HTMLAudioElement`): Chrome and Edge 80+, Firefox 74+,
Safari 13.1+ and their mobile versions. Node.js is supported for importing (SSR) but not for
playback.

The package ships ES modules and CommonJS as ES2020 code, with an `exports` map. webpack 5, Vite
and esbuild need no setup. Tools that ignore `exports` (Jest 27, webpack 4, TypeScript's `node10`
module resolution) still resolve `audioq/queue`, but webpack 4 cannot parse ES2020 syntax: there,
pass `node_modules/audioq` through Babel (`babel-loader`) like your own code.

## Development

Developing audioq needs Node 20.19+, 22.13+ or 24+ (the library itself runs in any browser).

```bash
npm install
npm test               # unit tests
npm run validate       # quick checks (format, lint, types, tests), also the pre-commit hook
npm run validate:all   # every validation gate, with a report
```

`npm run validate:all` runs every validation gate: formatting, spelling, lint, strict type
checks, tests with per-file coverage, a test file for every source file, a test reference for
every exported function and method, documentation for the whole public API, zero runtime dependencies, no circular imports,
size limits, a public API snapshot, README and JSDoc examples that compile, changelog order, the
build, both module formats, SSR-safe import, bundle size, the published file list, and consumers of
the packed tarball that type-check. Run `npm run validate:all -- --list` to see them all.

Each run writes `.validation-reports/<timestamp>/report.md` (failing gates first, with every
problem), `report.json`, and a log per gate. The newest 5 runs are kept. Other useful options:
`--only=lint,build` and `--skip=bundle-size`.

After changing a function in `src/queue.ts`, run `npm run generate` to regenerate the top-level
functions, and `npm run api:update` if the public API changed on purpose.

## License

MIT
