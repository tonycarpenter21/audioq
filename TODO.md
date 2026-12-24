Not planned as APIs (a timer does it; recipes are in the README):
- Sleep timer
- Scheduled playback at a predetermined time

Potential New Package Features:
- Sample-accurate gapless playback. Needs decoding whole files into Web Audio buffers (memory
  heavy; specialist libraries like gapless-5 do this). `setCrossfade(channel, 50)` hides the
  small gap between items for most music.
- Accessibility - audio descriptions (a second channel with ducking already covers most uses)

Needs real-device testing:
- iOS Safari: preloaded files (blob: URLs) play, including ones served as application/octet-stream
- iOS: AudioContext "interrupted" state after phone calls and Siri
- Android Chrome: deferred media loading in background tabs vs `loadTimeoutMs`
