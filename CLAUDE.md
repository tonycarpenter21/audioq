# audioq: notes for coding agents

audioq is a zero-dependency TypeScript library for queueing audio in the browser: independent
channels that each play their queue in order, with fades, ducking, playlists, sprites, cues,
lock-screen controls and iOS workarounds. Two sibling repositories go with it, checked out next to
this one:

- `../audio-queue-docs`: the Docusaurus docs site (also generates `llms.txt` / `llms-full.txt`).
- `../audio-queue-demo`: a React demo (built with Vite) with a device-testing toolkit.

## Commands

```bash
npm run validate:all   # every gate; must pass before committing (reports in .validation-reports/)
npm run validate       # quick subset (pre-commit and pre-push hooks run it)
npm run generate       # regenerate src/default-queue.ts from src/queue.ts
npm run api:update     # refresh api/public-api.json after an intentional API change
npm run spell          # cspell, US English
npm run knip           # unused files, exports and dependencies
```

`npm run validate:all -- --list` lists the gates; `--only=a,b` and `--skip=a` select them.

## Architecture

- `src/queue.ts` is the `audioq/queue` entry point: `createAudioQueue()` plus one function per
  operation, queue first (`queueAudio(queue, src)`). A queue is opaque (`AudioQueue`); functions
  reach the engine with `engineOf(queue)`.
- `src/default-queue.ts` is GENERATED (`npm run generate`): the top-level functions of `audioq`,
  each a wrapper on a lazily created default queue. Never edit it by hand.
- `src/engine.ts` holds `QueueEngine` (`@internal`): playback, routing, fades, iOS handling. Its
  member names are shortened at build time (`scripts/mangle.mjs`), so never read one with a
  runtime string.
- Optional modules stay tree-shakable and take the queue last, defaulting to the default queue:
  `media-session.ts`, `store.ts`, `preload.ts`, `sprite.ts`.
- The internal classes (`QueueEngine`, `Channel`, `Emitter`, `WebAudioEngine`) stay classes; the
  public API is functions.
- Module-level state goes through `sharedValue` (`src/shared-state.ts`), so the ESM and CommonJS
  builds of one version share it when an app loads both (default queue, preload memory, the
  lock-screen connection). Its
  `VERSION` must equal package.json's (gate `package-metadata`).
- Listeners that optional modules register are wrapped in `keepAcrossReset`
  (`src/kept-listeners.ts`): resets remove the app's listeners, not these.
- Declarations are built into dist/types (CommonJS); dist/esm holds one declaration file per
  entry point that re-exports them, so both conditions name the same types. `queue/` holds a
  package.json stub for tools that ignore `exports`.

## Conventions

- Adding or changing public API: follow `.claude/skills/add-public-api/SKILL.md`. Checking a
  change in the demo and docs: `.claude/skills/verify-in-demo/SKILL.md`.
- Every source file has a paired test file (`__tests__/<module>.test.ts`), and every export is
  used in that file. Tests sit next to the code they exercise, titled by behavior, never by
  review or bug IDs.
- US English (cspell gate). Comments and test names describe what something is, not when it
  changed: no "v2", "v3", "new", "now uses". No hard-coded counts of gates or tests in docs.
- No `else` after `return`; JSDoc on every public symbol; kebab-case file names.
- Readability over byte savings. Zero runtime dependencies.
- Behavior changes go in CHANGELOG.md, README.md and the docs site in the same change.

## iOS facts (measured on an iPhone with the demo's /diagnostics)

Fixes are based on measurements, not on device-tuned constants. Re-measure before changing them.

- iOS ignores `HTMLMediaElement.volume`; volume, fades and ducking need Web Audio. `muted` works.
- A sound routed through Web Audio goes silent when the page is hidden or the phone locks, so
  `webAudio: 'auto'` routes a sound only once it needs it (volume between 0 and 1, panning, an
  analyzer). Routing a sound that is already playing stalls it for about 150-500 ms; starting the
  AudioContext early does not help, and neither does handing off to a second, already-routed copy
  of the sound: the copy stalls too (up to 1.7 s) and drifts 120-500 ms behind. `setChannelWebAudio(channel, 'force' | 'off')` lets an app
  choose per channel.
- Resuming a paused element with `play()` jumps about 0.5 s ahead (plain) or replays buffered
  audio (routed). audioq reloads the element and seeks back (`reloadAtPosition`). iOS repeats a
  few tens of milliseconds at the pause point; accepted on purpose.
- An element preloaded in the background while another plays can report "playing" and never
  advance, so upcoming items are not preloaded on iOS.
- The reported position stands still for about 100 ms shortly after a sound starts.
- A crossfade needs the outgoing sound routed (iOS ignores element volume); unrouted, the next item
  starts when the current one ends instead.
- With everything paused, iOS suspends the page within seconds once the screen goes dark (its
  timers stop): a lock-screen play press then reaches audioq only when the phone is unlocked, and
  the widget switches to another app meanwhile. With the screen still on, a press a few seconds
  after pausing arrives at once. Nothing a page can do changes this.
- A play() made as the page wakes can be dropped: of two channels resumed by one lock-screen press,
  only the connected one started (measured twice). audioq plays a dropped resume again once the
  page is visible (`retryWhenVisible`), even when the channel was reported paused in the
  meantime, and pauses a resume that has had no `playing` event after `loadTimeoutMs`
  (`startLoadTimer`). Which form a dropped play() takes on a device (silent, rejected, or a
  `pause` event) is not measured yet; all three are handled.
- When the sound the widget follows ends while another plays, iOS sets the session's
  `playbackState` to "paused" by itself, and with no metadata shows the page title.
  connectMediaSession then shows the playing channel's item and sets the state again on every
  event.
- iOS shows one lock-screen widget for all of a page's audio and sends its buttons to
  `connectMediaSession`'s handlers, so play and pause act on every channel; seek, next and
  previous act on the connected channel.

## Device testing

In `../audio-queue-demo`: `npm run phone:local` builds and installs this checkout, builds the demo
with its device-testing tools (`VITE_DEVICE_QA=true`) and serves it on the local network.
On the phone: `/diagnostics` (experiments that ask what was heard), any page with `?record`
(session recording: audioq's debug log, lock-screen actions, page events, positions) and
`/queue-management?trace` (progress-bar frames). Reports are saved in the demo's `qa-reports/`.
The public build (`npm run deploy`) leaves these tools out.

## Git

- Work on the feature branch; never push to `main`. No pull requests unless asked.
- Branches are periodically squashed to one commit and force-pushed; after that, a local checkout
  needs `git fetch` and `git reset --hard origin/<branch>`, not `git pull`.
