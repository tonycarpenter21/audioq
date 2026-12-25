---
name: verify-in-demo
description: Try an unpublished audioq build in the demo app and docs site, and run their checks (demo type-check, build and Chromium e2e walkthrough; docs example type-check and build). Use after library changes, before asking for device QA.
---

# Verifying audioq in the demo and docs

The demo (`../audio-queue-demo`) and docs (`../audio-queue-docs`) are separate repositories.
Until a version is published, test the library through a packed tarball.

## 1. Pack the library

```bash
npm run validate:all
```

## 2. Install it in the demo, without changing package.json

```bash
cd ../audio-queue-demo
node scripts/use-local-audioq.js
```

It builds and packs `../audioq` and installs the tarball with `npm install --no-save`, so
package.json and the lockfile keep pointing at the published version. Re-run it after every
library change (it is a copy, not a link).

## 3. Check the demo

```bash
npm run validate
```

It runs every check and prints a summary: the installed audioq version, compiler and lint
strictness, formatting, spelling, lint (zero warnings), stylelint, types, unit tests, unused code
(knip, a warning), the build, and `npm run e2e` (it serves the build with HTTP Range support, like
GitHub Pages, and walks every tab in Chromium with assertions; Python's `http.server` lacks Range
support, which breaks seeking and sprites). Use `npm run validate -- --skip-e2e` for a quick pass.
When you add a feature to the demo, add a `check(...)` for it in `scripts/e2e/run.js`.

Any other `npm install` in the demo removes the `--no-save` tarball again (the version check
fails and says so): reinstall it after adding dependencies.

Demo conventions:

- Examples live in `src/MultiChannelExampleBlock/` (`exampleData.ts`, `v3Examples.ts`). Each
  declares `channel` (0, 1 or 'global') and `enabledWhen` ('always', 'hasAudio', 'idle',
  'playing', 'paused'); button text is free. The rules are in `src/ExampleTab/exampleOrganizer.ts`.
- Async button handlers return their promise; fire-and-forget calls are written `void call()`.
- A tab shows only the channels that have examples. Group related buttons into small tabs
  rather than growing one tab: shared buttons are named controls composed per tab (see
  `playlistControls` in `v3Examples.ts`).
- Live panels (now playing, captions, spectrums) go in `beside` in `tabComponentConfig.tsx`:
  they stay in view next to the controls; on phones they are shown in the dock at the bottom of
  the screen (see "Phone layout" in the demo's CLAUDE.md). Settings the buttons use go in `above`.
- Developer tools (the audioq event log) live in the on-page debug console, not on a tab;
  buttons whose result is a log call `showDebugConsole()`.
- Read channel state with the `useChannel` hook (createChannelStore), not polling.
- Settings a tab changes must be reset in `performFullCleanup` (src/App.tsx) or the tab
  component's cleanup.

## 4. Check the docs

```bash
cd ../audio-queue-docs
AUDIOQ_DIR=../audioq npm run validate
```

Examples compile against the built types, every page is in the sidebar, the tsconfig stays
strict, the site's own code type-checks, and the build fails on broken links and anchors.

## 5. Hand over for device QA

`npm run phone` in the demo builds it, serves it on every network interface (with HTTP Range
support) and prints the addresses to open on a phone on the same Wi-Fi. Prefer it over
`npm start`, whose network address detection fails on some machines (Windows with virtual
adapters).
`npm run phone:local` first builds, packs and installs the sibling `../audioq` checkout (no
package.json change), so the user only needs to pull both repositories.
The device-testing tools (`/diagnostics`, `?trace`, `?record`) exist only in builds made with
`VITE_DEVICE_QA=true` (`npm run phone`, `npm run e2e`, and validate's e2e build); the public
build that `npm run deploy` publishes leaves them out. validate's "public build" check builds
exactly what the deploy would publish (so a `VITE_DEVICE_QA=true` left in the shell or in
`.env.local` fails it), the deploy refuses such a build, and the walkthrough also opens the public
build the way GitHub Pages serves it. For the tools under `npm start`, set the variable in
`.env.development.local`, which builds do not read.

For iOS problems, ask the user to open `/audio-queue-demo/diagnostics` on the phone and tap each
experiment's Run button. Every run saves a JSON report under `qa-reports/` in the demo folder on
their computer (play() results, events, audioq's debug log, position samples). Read the latest
report (it holds every result so far) before changing anything. To test a new idea, add an
experiment to `src/Diagnostics/experiments.ts` first: each one starts its first sound
synchronously in the tap, and Chromium plays every one of them (a baseline for the harness).

Other recorders, each saving to `qa-reports/` the same way:

- `/queue-management?trace`: every frame for 4 s after a sound starts (position, bar widths).
- Any page with `?record` (e.g. `/playback-and-lock-screen?record`): a session recording for
  lock-screen and app-switching tests: audioq's debug log (including `media session: <action>`
  for lock-screen buttons and `the browser or OS paused/resumed playback (not audioq)`), page
  lifecycle events, a position line per second, and the user's note. If sending fails (the
  computer's server is not running), the panel offers "Download recording".

Tell the user what to try on a phone; iOS behavior (autoplay, volume through Web Audio, lock
screen) cannot be tested in Chromium. Open questions are listed under "Needs real-device
testing" in TODO.md.
