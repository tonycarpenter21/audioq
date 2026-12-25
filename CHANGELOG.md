# Changelog

All notable changes to this project will be documented in this file.

## [3.0.0] - 2026-12-02

A rewrite focused on correctness, small size and predictable behavior. Most code using the
top-level functions keeps working; see [MIGRATION.md](MIGRATION.md) for the breaking changes.

### Added
- **`createAudioQueue(config)`** and the **`audioq/queue`** entry point: independent queues with
  their own configuration (several players on one page, isolated tests), used through plain
  functions that take the queue first (`queueAudio(queue, '/a.mp3')`). A queue is an opaque value
  with no methods, so bundlers drop every function an app does not import. The top-level
  functions of `audioq` use a lazily created default queue, so importing audioq has no side
  effects and is safe during server-side rendering.
- **Item handles**: `queueAudio` resolves to `{ id, src, channelNumber, started, finished }`.
  `started` resolves `true`/`false`; `finished` resolves `'ended' | 'stopped' | 'error' |
  'removed' | 'skipped'`. Both always settle.
- **Unsubscribe functions**: every `on*` function returns a function that removes just that
  listener. Every `off*` function accepts an optional callback to remove only that one.
- **Autoplay unlock**: when the browser blocks playback until the user interacts, the item stays
  queued, one `AutoplayBlocked` error is reported, and playback starts on the next pointer or key
  press. `unlockAudio()` does the same from your own handler. A resume the browser refuses for the
  same reason reports `AutoplayBlocked` and leaves the channel paused; `resumeChannel` (and the
  lock-screen play button, for the connected channel) also tries an item that is still waiting
  for a gesture. The error
  reports how many items wait behind the blocked one.
- **Load timeout** (`loadTimeoutMs`, default 15s): an item that never starts is skipped with a
  `Timeout` error instead of stalling the channel forever. A resume, with or without a fade,
  that has not started playing by then is paused again and its channel reports paused, so it can
  be resumed. A resume made while the page is hidden (iOS can drop one) is played again once the
  page is visible, unless it played or the app paused the channel in the meantime; this does not
  depend on `loadTimeoutMs`. The debug log says why.
- **Prefetching** (`prefetchCount`, default 1): only the playing item and the next one are loaded;
  later items are not downloaded until they are close to playing.
- `AudioCompleteInfo.reason` (`'ended' | 'stopped' | 'error'`), `QueueItem.id`,
  `AudioErrorType.AutoplayBlocked`, `crossOrigin` item option, `logger` and `maxChannels` config.
- Dual ESM + CommonJS build with an `exports` map and `sideEffects: false` (tree-shakable, also
  where esbuild reads the flag), and one set of declarations for both (correct types under
  TypeScript's `node16`/`nodenext`; a queue typed through `import` is accepted by code typed
  through `require`). `audioq/queue` also resolves in tools that ignore `exports` (Jest 27,
  webpack 4, TypeScript's `node10` resolution); webpack 4 cannot parse the ES2020 code, so there
  the package has to go through Babel. When an app loads both builds, they share one default
  queue; where the global object cannot take properties (hardened realms), each build keeps its
  own state. About 15 KB minified and gzipped with every feature (9 KB for `queueAudio` alone),
  down from about 30 KB gzipped in 2.x.
- **Blob and File sources**: `queueAudio(blob)` for fetched or generated audio (text-to-speech);
  object URLs are created and revoked for you.
- **Item metadata** (`metadata` option): title, artist, artwork and any fields of your own,
  returned with every event, snapshot, `getCurrentAudioInfo` and history entry.
- **`interrupt`** (stop and clear the channel, then play now, before anything a complete listener
  queues) and **`dedupeMs`** (ignore repeats of the same sound within a window, for notification
  bursts) options.
- **Playback controls**: `seekTo`, `seekBy`, `setPlaybackRate`/`getPlaybackRate` (0.25-4, pitch
  preserved; item rate × channel rate), `startAt` option, `setRepeatMode` (`'off' | 'one' |
  'all'`), `shuffleQueue`, `setChannelGap` (silence between items), `getHistory`/`clearHistory`
  (`historySize` config; lowering it trims the history). With repeat `'all'`, a skipped item stays
  in the rotation and a failed one leaves it.
- **`connectMediaSession`**: lock-screen and media-notification controls (tree-shakable). Pause
  pauses every channel; play resumes the channels the controls paused and the channels the
  browser or operating system paused (or whose resume never started), never one your app
  paused; stop clears the connected channel and pauses the rest; seek, next and previous act on
  the connected channel. While the connected channel is empty or paused, the item of a channel
  that plays is shown. One connection per page is live: connecting again replaces the earlier
  one. Keeps working through `destroyAllChannels()`.
- **Audio sprites and segments**: `endAt` option (with `startAt`; segments can loop) and
  `defineSprite(src, { name: [startMs, endMs] })` (tree-shakable). If a `startAt` seek is
  ignored (a server without HTTP Range support), it is retried when playback starts and a warning
  says why. `seekTo` and `seekBy` stay inside a segment (the lock-screen previous button restarts
  it at its own start) and `progress` runs from 0 to 1 across it; `currentTime` and `duration`
  remain positions in the file. `startAt` alone is only a starting point.
- **Cues**: `cues` option and `onAudioCue`/`offAudioCue` for captions, lyrics and lip-sync; ranged
  cues report enter and exit, point cues fire once; timed precisely and follow seeks (cues before
  `startAt` do not fire at the start; seeking back onto a point cue fires it). `parseWebVtt` turns
  a .vtt caption file into cues (tree-shakable); it reads what browsers read and keeps cue text as
  written.
- **Crossfade**: `setCrossfade(channel, ms)` overlaps consecutive items. On iOS, fading needs
  Web Audio: with `webAudio` `'auto'` or `'off'` the next item starts when the current one ends
  (the debug log says so); `setChannelWebAudio(channel, 'force')` crossfades there too.
- **Debug log**: `setQueueConfig({ debug: true })` logs every queue event through `logger.debug`.
- **Visualizer data**: `getChannelAnalyzer(channel)` returns an `AnalyserNode` for frequency and
  waveform data.
- **Stereo panning**: `setChannelPan`/`getChannelPan` (-1 left to 1 right), through Web Audio.
- **Muting**: `setMuted`/`isMuted` and `setChannelMuted`/`isChannelMuted` keep volumes, so
  unmuting restores the mix.
- **Preloading**: `preloadAudio`, `isAudioPreloaded` and `releasePreloadedAudio` keep files in
  memory for instant, offline-capable playback; queued items use them automatically. Files
  served with a generic Content-Type get their audio type from the extension (for Safari). A
  result is `ok` only when the file is in memory.
- **`createChannelStore`**: a channel's state as a store for React (`useSyncExternalStore`),
  Svelte, Vue and Solid (tree-shakable). Follows volume, muting, speed and ducking changes while
  paused, and keeps working through `destroyAllChannels()`.
- **OS pause/play detection**: when a phone call, unplugged headphones, the lock screen or Control
  Center pauses or plays audio, the channel state follows and pause/resume events fire. A pause
  followed at once by a resume reports one pause and one resume, and `resumeWithFade` keeps its
  fade-in. Skipping or interrupting on a paused channel fires `resume` for the item that plays.
- **`pauseWhenHidden`** config (a channel the app or the lock screen paused stays paused when
  the page shows again; switching it off resumes the channels it paused), `isLoading` and
  `playbackRate` in `AudioInfo`, `id` and `metadata` in every payload.
- **Played time**: `playedMs` in the complete event and in history is the audio that was heard,
  in milliseconds of the file: `startAt` and seeks are not counted, every pass of a loop is, and
  each repeat reports its own.
- `destroyChannel` and `destroyAllChannels` also stop and release what a listener queues while
  they run (a playlist that queues the next track on complete).
- `npm run validate:all`: validation gates (formatting, spelling, lint, types, tests, build,
  bundle size, API, examples, consumers of the packed tarball) with reports in
  `.validation-reports/`, run by CI on every push and pull request (Node 20, 22 and 24).
- The debug log (`debug: true`) also records lock-screen button presses and pauses or plays
  the browser or OS made by itself.
- Volume transitions (`setChannelVolume` with a duration, `transitionVolume`) wait while their
  channel is paused and continue on resume.
- **`setChannelWebAudio(channel, mode)`** / `getChannelWebAudio(channel)`: `'auto'`, `'force'` or
  `'off'` per channel, overriding `webAudio`. On iOS, `'force'` gives smooth fades from the start
  (silent while locked) and `'off'` keeps lock-screen playback (no volume control).

### Fixed
- Errors were handled twice per failure, scheduling duplicate retries; a failing *waiting* item
  was played on top of the current one and could evict the healthy current item; retries kept
  running after `stopAllAudio()`/`destroyChannel()` and could play audio after the user stopped it.
- Sounds queued before the first user interaction were retried, then skipped, until the whole
  queue was empty.
- The `stalled` and `abort` events were treated as fatal and restarted the track from the start.
- Subscribing to (or setting the volume of) a higher channel first, or destroying a channel,
  left holes that made later `queueAudio` calls throw a `TypeError`. `NaN` or fractional channel
  numbers threw `TypeError` instead of a clear `RangeError`.
- Resuming during a fade-out left the channel paused, because the canceled fade restarted itself.
- With ducking configured, the priority sound waited for the duck fade before starting, and never
  started in a background tab (requestAnimationFrame does not run there). Fades now use timers.
- A per-item `volume` overwrote the channel volume; global volume was skipped for items with an
  explicit volume; volume transitions on idle channels were dropped; channels that started while
  ducking was active were not ducked.
- On iOS, cross-origin audio without CORS headers played as silence (Web Audio routing is now used
  only for same-origin sources or items with `crossOrigin` set).
- On iOS, audio routed through Web Audio lost lock-screen and background playback, and could resume
  from an earlier pause point (WebKit bugs). Routing is now used only while a sound's volume is
  between silent and full (or it is panned or analyzed); muting uses the element's `muted` flag.
- On iOS, resuming after a pause skipped about half a second (words were lost), or, for audio
  routed through Web Audio, replayed audio from before the pause. Resuming on iOS now reloads the
  element and seeks back to the paused position; `getCurrentAudioInfo` and progress report that
  position while it reloads.
- On iOS, a queue could stop on its third item: the item reported that it was playing but never
  advanced. Its element had been preloaded in the background while the previous item played;
  on iOS, upcoming items are no longer preloaded, and each element is created when its turn comes.
- A new `AudioContext` was created per channel and never closed. One shared context is now created
  only when needed and closed by `destroyAllChannels()`.
- Every queued item started downloading immediately; finished, stopped and removed items kept their
  network and decoder resources (`destroyChannel` never actually released them).
- `blob:` URLs, `data:audio` URIs, `../` paths and app schemes (`capacitor://`) were rejected by
  the URL check. The check gave no protection (audio elements never execute script URLs).
- File names in events were HTML-escaped (`rock &amp; roll.mp3` showed literally in React and Vue).
- Changelog dates for 2.0.0, 1.4.0 and 1.6.0-1.12.0 corrected from the git history.

### Changed (breaking)
- Requires browsers from 2020 onwards (ES2020: Chrome/Edge 80, Firefox 74, Safari 13.1).
- An item that ends or fails while its channel is paused (or while a pause is fading out) leaves
  the channel paused on the next item; skipping with `stopCurrentAudioInChannel` still plays the
  next item.
- `resumeChannel`, `togglePauseChannel` and the fade toggles cancel a pause that is still fading
  out, and fade back in from where it got to (no jump in volume). A fade that starts part-way
  takes the matching share of its length.
- `stopAllAudio`, `destroyChannel` and `destroyAllChannels` take effect immediately, even without
  `await`; `destroyAllChannels` also resets the global volume.
- Blocked autoplay is retried on `mousedown`, `keydown`, `pointerup` and `touchend` (the events
  that grant permission to play), and reported once per item.
- `loadTimeoutMs` must be at most 2147483647 (timers cannot wait longer); the per-call
  `maxQueueSize` must be at least 1.

### Removed (breaking)
- Automatic retry system: `setRetryConfig`, `getRetryConfig`, `retryFailedAudio`,
  `setErrorRecovery`, `getErrorRecovery` and the related types. Failed items are reported and
  skipped; re-queue them from `onAudioError` if you want retries.
- `audioChannels` (mutable internal state behind a Proxy).
- Internal helpers: `validateAudioUrl`, `sanitizeForDisplay`, `cleanWebpackFilename`,
  `createQueueSnapshot`, `getAudioInfoFromElement`, the Web Audio node functions
  (`createWebAudioNodes`, `cleanupWebAudioNodes`, `getAudioContext`, `setWebAudioVolume`,
  `getWebAudioVolume`, `resumeAudioContext`, `shouldUseWebAudio`), `setWebAudioConfig` and
  `getWebAudioConfig` (use `setQueueConfig({ webAudio })` and `getWebAudioSupport()`),
  `TimerType`, `GLOBAL_PROGRESS_KEY`.
- `AudioErrorType.Permission` (blocked playback is now `AutoplayBlocked`).
- The committed `dist/` folder.

## [2.0.0] - 2026-01-07

### Changed
- **BREAKING**: Package renamed from `audio-channel-queue` to `audioq`
  - **NPM package name**: Install with `npm install audioq` instead of `npm install audio-channel-queue`
  - **No API changes**: All functionality remains identical to version 1.13.1
  - **No code changes required**: Your existing imports and function calls work exactly the same
  - **Migration**: Simply update your `package.json` dependency from `audio-channel-queue` to `audioq`
  - **Old package deprecated**: The `audio-channel-queue` package will show a deprecation notice on npm

### Reason for Rename
- Shorter, more memorable package name
- Easier to search for on NPM
- Easier to type and reference in code

## [1.13.0] - 2026-01-06

### Added
- **Global Volume Control**: New functionality to scale all channel volumes globally while preserving individual channel volume ratios
  - Allows master volume control while maintaining relative volume differences between channels
  - Useful for application-wide volume settings and accessibility controls

### Fixed
- **Web Audio API Compatibility**: Fixed volume control issues on iOS devices
  - Volume changes and transitions now work properly on iOS browsers
  - Implemented fallback mechanisms for browsers with limited Web Audio API support

## [1.12.0] - 2025-07-08

### Changed - Code Quality & Type Safety Improvements
- **Volume Ducking Timing**: Updated ducking resume timing to match other audio timing operations for consistency
- **Interface Organization**: Organized all interfaces alphabetically for better maintainability and code readability
- **Documentation Updates**: Enhanced README with proper `async`/`await` syntax for all asynchronous functions
- **Fallbacks**: Added channel 0 fallbacks for offAudioStart, offAudioComplete, offAudioPause, offAudioResume, and offQueueChange with associated testing

### Added
- **AudioErrorType Enum**: New enum for better error type categorization and type safety

### BREAKING CHANGES
- **Removed deprecated `priority` property**: The `priority` property has been removed from `AudioQueueOptions` interface
  - **Migration**: Use `addToFront: true` instead of `priority: true`
  - **Reason**: API simplification - both properties did exactly the same thing
  - **Alternative**: The `queueAudioPriority()` function remains available and unchanged
- **Removed duplicate `fadeVolume` function**: The `fadeVolume` function has been removed as it was identical to `transitionVolume`
  - **Migration**: Use `transitionVolume()` instead of `fadeVolume()` - same parameters and behavior
  - **Reason**: API simplification - both functions did exactly the same thing
  - **No functionality lost**: `transitionVolume` provides all the same capabilities

## [1.11.0] - 2025-07-02

### Added - Complete Event System API Coverage 🎵
- **🎧 Missing Event Cleanup Functions**: Added complementing "off" functions for complete event management
  - `offAudioStart(channelNumber)` - Remove audio start event listeners for a specific channel
  - `offAudioComplete(channelNumber)` - Remove audio complete event listeners for a specific channel
  - **API Consistency**: Now every "on" event function has a corresponding "off" function for cleanup

### Changed - Enhanced Event System Completeness
- **Full Event Lifecycle Management**: Event subscription system now provides complete control over all audio lifecycle events
  - Start events: `onAudioStart` / `offAudioStart`
  - Complete events: `onAudioComplete` / `offAudioComplete`  
  - Pause events: `onAudioPause` / `offAudioPause`
  - Resume events: `onAudioResume` / `offAudioResume`
  - Progress events: `onAudioProgress` / `offAudioProgress`
  - Queue events: `onQueueChange` / `offQueueChange`
  - Error events: `onAudioError` / `offAudioError`

### Technical Improvements
- **Comprehensive Test Coverage**: Added full test suite for new functions including edge cases
  - Non-existent channel handling
  - Undefined callback set management  
  - Selective callback clearing (only affects target callbacks, preserves others)
  - Cross-channel isolation testing
- Added tests to validate the warning system for direct modification of channels
- Removed set timeouts from testing

## [1.10.0] - 2025-06-29

### Added - Advanced Queue Manipulation System 🎵
- **🎛️ Queue Item Management**: Direct control over individual queue items
  - `removeQueuedItem(queueSlotNumber, channelNumber?)` - Remove specific items from queue by index
  - `reorderQueue(currentSlot, newSlot, channelNumber?)` - Move items to different positions in queue
  - `swapQueueItems(slotA, slotB, channelNumber?)` - Swap positions of two queue items
  - **Safety protections**: Cannot manipulate currently playing audio (index 0)

- **🎪 Smart Queue Operations**: Advanced queue management utilities  
  - `clearQueueAfterCurrent(channelNumber?)` - Clear everything after current audio
  - `getQueueItemInfo(queueSlotNumber, channelNumber?)` - Get detailed info about specific queue items
  - `getQueueLength(channelNumber?)` - Simple queue size check

- **📋 Enhanced Type System**: New interfaces for queue manipulation
  - `QueueManipulationResult` interface with success status, error messages, and updated queue snapshots

### Changed - Code Quality & Configuration Improvements
- **🧹 ESLint Configuration Enhancement**: Unified and DRY configuration system
  - Test files now inherit all source code quality standards
  - Only 2 specific relaxations for tests: `any` types for mocking and `console` for debugging

### Changed - API Consistency Improvements
  - `offAudioProgress` Now defaults to channel 0 when no parameter provided and existing code continues to work without changes
  - `getQueueSnapshot` Now defaults to channel 0 when no parameter provided and existing code continues to work without changes

### Improved - Test Suite & Code Coverage
- **🧪 Test Code Quality**: Eliminated `any` types from test files
  - Increased test coverage
  - Proper TypeScript typing for all mocks and test utilities
  - Created `toHTMLAudioElement` helper for clean type conversions
  - All test files now pass strict TypeScript and ESLint checks

### Technical Improvements
- **Excluded index.ts from coverage** reporting (barrel export file)
- **Improved mock typing** with proper TypeScript interfaces
- **Enhanced test reliability** with better async handling patterns

### Fixed
- **Critical Volume Ducking Bug**: Fixed issue where `channel.volume` was incorrectly modified during ducking operations
  - Channel volumes now properly maintain their desired levels during ducking/restoration
  - Only audio element volumes are modified during ducking, preserving user-set channel volumes
- **Priority Channel Ducking**: Fixed volume ducking logic for priority channels to preserve channel state consistency

## [1.9.0] - 2025-06-21

### Changed - TypeScript Code Quality & Standards Implementation 🎯
  - Configuration defaults preserve `0` durations and empty configs
  - Retry attempts and Map.get() operations now handle falsy values correctly

- **🧹 Linting & Code Standards**: Achieved zero linting errors and warnings across entire codebase
  - **Enhanced type declarations**: All variables now have explicit types 

### Technical Improvements
- **Implemented Prettier & ESLint**: Implemented formatting packages to improve code style consistency in the repo.
- **Enhanced type mapping**: Progress callbacks now use proper symbol-based keys for type safety
- **Better mock typing**: Test setup uses proper function types instead of generic Function type
- **Explicit variable typing**: All Map, WeakMap, and loop variables have explicit type annotations
- **Symbol-based constants**: Replaced type assertions with proper symbol constants for global operations

### Fixed
- **Type assertion safety**: Eliminated all `null as any` type assertions that could cause runtime errors
- **Progress callback typing**: Fixed type safety issues in global progress callback management
- **Test compilation**: Resolved TypeScript compilation errors in test files

## [1.8.0] - 2025-06-19

### Added - Enhanced Fade System & Type Safety Improvements 🎵
- **🎛️ Improved Fade Types**: Enhanced fade options with consistent timing and better Linear support
  - `Linear` - Steady, consistent fade (800ms, linear transition)
  - `Gentle` - Smooth, subtle fade (800ms, ease-out → ease-in)
  - `Dramatic` - Quick, pronounced fade (800ms, ease-in → ease-out)
  - **Automatic pairing**: Resume operations use the complementary curve of the pause operation
  - **No manual curve management**: Users just pick the feel they want, package handles the rest

- **🎯 Enhanced Type Safety**: Converted string literal types to enums for better IntelliSense support
  - `EasingType` enum with `Linear`, `EaseIn`, `EaseOut`, `EaseInOut` values
  - `FadeType` enum with `Linear`, `Gentle`, `Dramatic` values
  - **Backward compatibility**: Enum string values match previous literal types exactly

- **🔧 Improved Configuration System**: Better fade and easing configuration management
  - All fade configurations now use enum keys for consistency
  - Enhanced `VolumeConfig.transitionEasing` to use `EasingType` enum
  - Updated `FADE_CONFIGS` mapping to use enum property keys

### Technical Improvements
- **Backward compatibility maintained** - existing string usage continues to work
- **Enhanced TypeScript definitions** for all enum types and related interfaces

## [1.7.0] - 2025-06-19

### Added - Comprehensive Error Handling & Recovery System 🚨
- **🔧 Error Detection & Categorization**: Automatic error type classification
  - `onAudioError(channelNumber, callback)` - Subscribe to error events with detailed error information
  - `offAudioError(channelNumber, callback)` - Remove error event listeners
  - **Error categorization**: Network, decode, unsupported, permission, abort, timeout, and unknown error types
  - **Rich error context**: Error type, retry attempt, remaining queue items, timestamps, and file information

- **🔄 Smart Retry Logic with Exponential Backoff**: Automatic recovery from transient failures
  - `setRetryConfig(config)` - Configure retry behavior (max attempts, delays, timeouts)
  - `getRetryConfig()` - Get current retry configuration
  - `retryFailedAudio(channelNumber)` - Manually retry failed audio
  - **Exponential backoff**: Progressive delay increases (1s → 2s → 4s → 8s) to avoid overwhelming servers
  - **Fallback URL support**: Automatically tries backup servers/CDNs when primary source fails
  - **Configurable timeouts**: Set maximum wait times for audio loading
  - **Skip vs preserve**: Choose to skip failed tracks or keep retrying

- **🎵 Advanced Error Recovery**: Intelligent queue management during failures
  - `setErrorRecovery(options)` - Configure error recovery behavior
  - `getErrorRecovery()` - Get current recovery settings
  - **Auto-continue playback**: Automatically plays next track when current fails
  - **Queue preservation**: Keeps remaining tracks even if one fails
  - **User feedback options**: Optional error notifications and analytics logging
  - **Graceful degradation**: Maintains audio experience even when some sources fail

### Added - Enhanced Type System & Utilities
- **📋 QueueItem Type**: Complete type definition for individual queue items
  - New `QueueItem` interface with duration, filename, playing status, looping state, source URL, and volume
  - Enhanced type safety for queue manipulation and display
  - Full TypeScript intellisense support for queue item properties

- **🛠️ Utility Function Exports**: Previously internal utilities now publicly available
  - `extractFileName(url)` - Extract clean filenames from URLs for display
  - `getAudioInfoFromElement(audio, channel)` - Extract comprehensive audio metadata
  - `createQueueSnapshot(channel)` - Generate detailed queue state snapshots
  - `cleanWebpackFilename(filename)` - Clean up bundled filenames for better UX

### Changed - Code Quality & Architecture Improvements
  - Improved performance by removing unnecessary runtime checks

- **⚡ Volume Transition Improvements**: More precise volume control behavior
  - Better API contract: Short durations (1-5ms) now execute as requested instead of instant
  - Improved test reliability through proper mocking instead of production code workarounds

- **🏗️ Enhanced Test Architecture**: Better separation of concerns in testing
  - Proper Jest mock preservation through test utilities
  - Faster test execution with optimized setTimeout mocking for volume transitions

### Added - Error Handling Integration Examples
- **Network failure simulation** with automatic retry and fallback URL demonstration
- **Mixed success/failure queue handling** showing graceful degradation
- **Real-time error monitoring** with detailed error event information
- **Custom recovery configuration** examples for different use cases
- **Multi-channel error isolation** ensuring independent error handling per channel

### Technical Improvements
- **Error event emission** with comprehensive error context and metadata
- **Timeout protection** for audio loading with configurable time limits
- **Memory-safe error handling** with proper cleanup of retry attempts and timeouts
- **Backward compatibility maintained** - all existing APIs continue to work without changes
- **Enhanced TypeScript definitions** for all new error handling interfaces and types

### Fixed
- **Test mock preservation**: Jest mocks now properly maintained during error handling setup
- **Volume transition precision**: Corrected timing behavior for short-duration volume changes
- **Code coupling issues**: Eliminated dependencies between production code and testing frameworks
- **Export completeness**: All utility functions and types now properly exported from package

## [1.6.0] - 2025-06-03

### Added - Major Feature Expansion 🚀
- **⏯️ Pause/Resume System**: Complete playback control for individual channels and all channels
  - `pauseChannel(channelNumber)` - Pause specific channel
  - `resumeChannel(channelNumber)` - Resume specific channel  
  - `togglePauseChannel(channelNumber)` - Toggle pause state
  - `pauseAllChannels()` - Emergency pause everything
  - `resumeAllChannels()` - Resume everything that was paused
  - `isChannelPaused(channelNumber)` - Check pause state
  - `getAllChannelsPauseState()` - Get all channel pause states

- **🔊 Volume Control with Ducking**: Dynamic volume management and automatic background audio reduction
  - `setChannelVolume(channelNumber, volume)` - Per-channel volume control (0-1 range)
  - `getChannelVolume(channelNumber)` - Get current channel volume
  - `setAllChannelsVolume(volume)` - Set all channels to same volume
  - `getAllChannelsVolume()` - Get all channel volumes
  - `setVolumeDucking(config)` - Auto-reduce background audio when priority audio plays
  - `clearVolumeDucking()` - Remove ducking configuration
  - `applyVolumeDucking()` and `restoreVolumeLevels()` - Manual ducking control
  - **Smooth volume transitions** with configurable easing (linear, ease-in, ease-out, ease-in-out)
  - **Advanced ducking configuration** with separate transition durations for duck and restore

- **🔄 Audio Looping**: Seamless audio looping for background music and ambient sounds
  - `queueAudio(url, channel, { loop: true })` - Enable looping for any audio
  - Enhanced `AudioInfo` interface with `isLooping` property
  - Perfect for background music, ambient sounds, and continuous audio

- **⚡ Priority Queueing**: Add urgent audio to the front of any queue
  - `queueAudioPriority(audioUrl, channelNumber, options)` - Dedicated priority function
  - `queueAudio(url, channel, { priority: true })` - Alternative priority syntax
  - Plays after current audio finishes (user-friendly, non-interrupting)

- **📊 Enhanced Audio Information**: Comprehensive audio metadata and state tracking
  - Updated `AudioInfo` interface with `isPaused`, `isLooping`, `volume` properties
  - Enhanced `QueueSnapshot` interface with pause state and volume information
  - New event callbacks: `onAudioPause(channelNumber, callback)`, `onAudioResume(channelNumber, callback)`
  - Real-time pause/resume state tracking across all channels

- **🎛️ Advanced Options System**: Flexible audio configuration
  - `AudioQueueOptions` interface supporting `loop`, `volume`, `priority`, `addToFront`
  - Volume options with automatic clamping (0-1 range) and NaN handling
  - Channel volume inheritance and per-audio volume overrides

### Added - New Module Structure
- **`src/pause.ts`** - Complete pause/resume functionality with state management
- **`src/volume.ts`** - Volume control, ducking, and smooth transitions
- **Enhanced `src/core.ts`** - AudioQueueOptions support, priority queueing, async stop functions
- **Enhanced `src/events.ts`** - Added pause/resume event emission
- **Enhanced `src/info.ts`** - Pause/resume event subscriptions
- **Enhanced `src/types.ts`** - New interfaces for volume config, audio options, pause callbacks

### Added - Comprehensive Testing
- **155 total tests** across all functionality (100% pass rate)
- **`__tests__/pause.test.ts`** - Complete pause/resume functionality testing (334 lines)
- **`__tests__/volume.test.ts`** - Volume control and ducking tests (474 lines)
- **`__tests__/core-enhancements.test.ts`** - Looping, priority queueing, options integration (388 lines)
- **Enhanced test utilities** with async waiting, floating-point comparisons, and proper mock management
- **Comprehensive edge case coverage** including error handling, state management, and integration scenarios

### Changed
- **All stop functions now async** (`stopCurrentAudioInChannel`, `stopAllAudioInChannel`, `stopAllAudio`) to support volume restoration
- **Enhanced channel structure** with pause state tracking and volume configuration
- **Improved MockAudioElement** in tests with proper lifecycle management and event simulation
- **Enhanced error handling** with graceful NaN volume handling and robust state management
- **README.md completely updated** with comprehensive examples for gaming, podcast, educational apps
- **Feature count expanded** from 8 to 16 total package features

### Fixed
- **Async timing issues** in tests with proper promise handling and event synchronization
- **Volume precision issues** with floating-point comparison utilities
- **Test reliability** with enhanced mock setup and cleanup procedures
- **Memory management** with proper event listener cleanup and state reset

### Technical Improvements
- **Smooth volume transitions** with configurable duration and easing functions
- **Modular volume ducking** with priority channel detection and automatic restoration
- **Non-blocking audio playback** to prevent test timeouts and improve responsiveness
- **Enhanced JSDoc documentation** with realistic usage examples for all new functions
- **Backward compatibility maintained** - all existing APIs continue to work without changes

### Examples Added
- **Gaming audio system** with background music, sound effects, and voice chat ducking
- **Radio/podcast app** with main content, commercial breaks, and ambient background
- **Educational app** with lessons, study music, and interactive feedback
- **React component examples** demonstrating real-time audio info display and control interfaces

## [1.5.0] - 2025-06-01

### Added
- **AudioInfo Interface**: New interface providing comprehensive audio metadata including duration, current time, progress, filename, playing status, and source URL
- **getCurrentAudioInfo()**: Function to get current audio information for a specific channel
- **getAllChannelsInfo()**: Function to get audio information for all channels
- **onAudioProgress()**: Real-time progress tracking with callback subscription
- **offAudioProgress()**: Function to remove progress listeners
- **getQueueSnapshot()**: Function to get complete queue state snapshots
- **onQueueChange()**: Subscribe to queue change events for visual updates
- **offQueueChange()**: Remove queue change listeners
- **onAudioStart()**: Subscribe to audio start events
- **onAudioComplete()**: Subscribe to audio completion events
- **Comprehensive test suite** with 64+ tests covering all functionality (85%+ code coverage)
- **Jest testing framework** with jsdom environment for realistic HTMLAudioElement testing
- **Test commands**: `npm test`, `npm run test:watch`, `npm run test:coverage`
- **Automatic filename extraction** from audio URLs
- **Real-time event listeners** for timeupdate, loadedmetadata, play, pause, and ended events
- **Comprehensive JSDoc documentation** for all functions with examples
- **Enhanced TypeScript support** with full type definitions for new features
- **cleanWebpackFilename()**: New utility function to remove webpack hash patterns from filenames for cleaner display names
- **Enhanced event timing**: onAudioStart now waits for both loadedmetadata and play events to ensure accurate duration information

### Changed
- **BREAKING**: Reorganized entire codebase into modular structure:
  - `src/types.ts` - All TypeScript interfaces and type definitions
  - `src/utils.ts` - Helper functions (filename extraction, audio info extraction)
  - `src/events.ts` - Event handling and emission logic
  - `src/info.ts` - Audio information and progress tracking functions
  - `src/core.ts` - Core queue management functions
  - `src/index.ts` - Main entry point with organized exports
- **Package entry point** changed from `dist/audio.js` to `dist/index.js`
- Extended internal channel structure to support multiple callback types
- Updated README with comprehensive examples and documentation for new features
- All time values now consistently returned in milliseconds
- Enhanced error handling for audio metadata edge cases
- **Object keys alphabetically sorted** throughout codebase for consistency
- **File-level JSDoc headers** added to all modules

### Fixed
- Improved event listener cleanup to prevent memory leaks
- Resolved circular dependency issues in module imports
- Enhanced TypeScript compilation configuration

### Migration Guide
- **No breaking changes to public API** - all existing function calls remain the same
- Import statements unchanged - the package automatically exports from the new modular structure

## [1.4.0] - 2024-09-13

### Added
- Implemented Jest and Jest Testing
- Created Changelog

### Changed
- Updated ReadMe

### Fixed
- Removed node_modules from git tracking

## [1.3.0] - 2024-09-11

### Changed
- Updated ReadMe

## [1.2.0] - 2024-09-11

### Changed
- Updated ReadMe

## [1.1.0] - 2024-09-11

### Changed
- Updated ReadMe

## [1.0.0] - 2024-09-11