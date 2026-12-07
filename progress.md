# YouTube Audio Jam & Sync — Project Status & Updates

**Last Updated:** 2026-12-07
**Active Git Branch:** `sync-audio` (commit `39ab019`, synced with `origin/sync-audio`)
**Latest Cloud iOS Build:** GitHub Actions Run `47673319358` — `YTAudioJam-ipa` (`288,195` bytes, `conclusion: success`)
https://github.com/Rx4445/youtube-audio-jam/actions/runs/47673319358

---

## 1. Current Capabilities (What Works Today)

### A. Standalone Native iOS App (`ios-app/`)
Built with SwiftUI + `AVAudioEngine`, compiled via XcodeGen + GitHub Actions (`macos-latest` in `.github/workflows/build-ios.yml`), sideloaded onto iPhone using Sideloadly.

- **Pure `#000000` / `#ffffff` UI** (`ContentView.swift`): High-contrast black background and white controls.
- **No-Laptop YouTube Extraction & Playback** (`YouTubeExtractor.swift`, `AudioJamPlayer.swift`):
  - Resolves YouTube search results and M4A audio streams directly on iPhone.
  - Downloads M4A audio via **512KB parallel HTTP `Range` chunks** (`d89506b`) to avoid YouTube single-GET throttling and getting stuck buffering.
  - Plays in background / with Lock Screen controls (`MPNowPlayingInfoCenter` / `MPRemoteCommandCenter` in `AudioJamPlayer.swift`).
- **Live Independent & Linked Speed/Pitch DSP** (`AudioJamPlayer.swift`):
  - Graph: `AVAudioPlayerNode` -> `AVAudioUnitVarispeed` -> `AVAudioUnitTimePitch` -> mixer.
  - Live speed/pitch updates without needing pause/unpause (`c2c8029`).
  - Independent sliders by default (`439d431`, `a68df46`) with an optional **Link Speed & Pitch** toggle.
- **Persistent Song Queue** (`fe77e8c`):
  - `+Queue` buttons on search results, drag/reorder/remove support, Play Next, Lock Screen Previous/Next, and automatic queue advance on track completion (even while screen is locked).
- **Spotify Jam-Style Live Room Sync** (`JamSyncManager.swift`, `AudioJamPlayer.swift`, `ContentView.swift`, `39ab019`):
  - **Host / Join** room via 6-character code, **Copy**, and **End / Leave** controls in the Jam card.
  - Syncs current `videoId`, queue, play/pause state, RTT clock-compensated playback position, speed, and pitch.
  - Guests can enqueue songs directly to the host's queue (`guest` topic).

### B. Chrome Extension (Root Directory)
Manifest V3 extension using `<video>.playbackRate` injection for speed and `chrome.tabCapture` + `offscreen.html` / `pitch-processor.js` for Web Audio DSP pitch control.

- **Core Files:** `manifest.json`, `popup.html`, `popup.js`, `background.js`, `offscreen.html`, `offscreen.js`, `pitch-processor.js`, `jam-sync.js`.
- **Autoplay Persistence** (`a5247e6`): Re-applies speed, `preservesPitch`, and pitch routing automatically across YouTube autoplay/navigation changes.
- **Jam Sync Integration** (`39ab019`): Shares the exact same Jam protocol as the iOS app (`JAM_HOST`, `JAM_JOIN`, `JAM_LEAVE`, `JAM_STATUS`, `JAM_SYNC_NOW` in `background.js` / `popup.js`), allowing Chrome ↔ iPhone or Chrome ↔ Chrome sync.

### C. Jam Sync Protocol (`JamSyncManager.swift` & `jam-sync.js`)
- **$0 Cost, Cross-Network (Wi-Fi / 4G / 5G):** Uses MQTT 3.1.1 over TLS WebSockets with automatic 4-second timeout failover across public brokers:
  1. `wss://broker.hivemq.com:8884/mqtt`
  2. `wss://test.mosquitto.org:8081/mqtt`
  3. `wss://broker.emqx.io:8884/mqtt`
- **Topics per Room (`yt-audio-jam/v1/rooms/<CODE>/...`):**
  - `state` (`RETAIN = true`): Host playback state (`videoId`, title, artist, queue, `isPlaying`, `position`, `sentAtMs`, `speed`, `pitch`, `ended`).
  - `guest`: Guest actions (e.g. `enqueue`).
  - `ping` & `pong/<clientId>`: RTT clock-offset estimation for position sync.
- **Queued Initial Publish:** Host state set immediately before `CONNACK` finishes is buffered (`pendingPublishState` / `pendingState`) and flushed right upon `CONNACK`.

---

## 2. Commit History Summary

| Commit | Summary |
|---|---|
| `39ab019` | Add Spotify Jam-style live audio sync across iOS and Chrome (`JamSyncManager.swift`, `jam-sync.js`, UI + wiring) |
| `fe77e8c` | Persistent song queue, `+Queue` buttons, Lock Screen prev/next, lock-screen auto-advance |
| `a68df46` | Reset legacy `ytJamLinked` preference so speed and pitch start unlinked on upgrade |
| `d89506b` | Download iOS M4A via 512KB parallel `Range` chunks to bypass YouTube single-GET throttling |
| `c2c8029` | Apply iOS speed and pitch updates live without needing pause/unpause |
| `439d431` | Default speed and pitch sliders to move independently on iOS |
| `a5247e6` | Persist speed, `preservesPitch`, and pitch routing across YouTube autoplay transitions |
| `da38980` | Standalone native iOS app and GitHub Actions `.ipa` build |
| `58bc84d` | Phase vocoder DSP, varispeed routing, black/white popup, iPhone PWA experiments |

---

## 3. Verified Checks (As of `39ab019`)

- **JavaScript Syntax:** `node -c` exited `0` for `jam-sync.js`, `background.js`, `offscreen.js`, `pitch-processor.js`, and `popup.js`.
- **Live MQTT Protocol Test:** Host/Guest Node test over public brokers exited `0` (`receivedStateOk: true`, `receivedEnqueueOk: true`, `hostEndedOk: true`, `pongClockOffsetMs: 10`).
- **iOS Cloud Build:** GitHub Actions run `47673319358` completed (`conclusion: success`) producing `YTAudioJam-ipa` (`288,195` bytes).

---

## 4. Open Next Feature Discussed (Not Yet Built)

When picking this project back up, the next enhancement discussed was a **zero-install Web Guest Player (GitHub Pages)** so a friend's phone can join a Jam session without sideloading `YTAudioJam.ipa` via Sideloadly:

- **Idea:** Host a static page on GitHub Pages (`?room=CODE`) speaking the exact same `jam-sync.js` MQTT topics + YouTube IFrame Player API.
- **Pros:** Works in Safari (iPhone) and Chrome (Android) with zero sideloading, **$0** server cost, syncs song, play/pause, seek position, speed (YouTube speed steps), and guest queueing. Add a **Share Link** button in `ContentView.swift` Jam card.
- **Known Browser Tradeoffs:**
  - No independent pitch shifting on mobile web embeds (YouTube audio streams block cross-origin Web Audio API processing).
  - iPhone Safari pauses background/lock-screen YouTube embed playback (screen must stay open on web; native sideloaded iOS app does not have this restriction).
  - Occasional third-party embed-blocked videos.

---

## 5. Quick Resume Commands

- **Reload Chrome Extension:** Open `chrome://extensions/`, click Reload on **YouTube Audio Jam** (path: `C:\Users\monkr\youtube-audio-jam`).
- **Install Latest iOS IPA:** Download `YTAudioJam-ipa` from GitHub Actions run `47673319358` and sideload with Sideloadly.
- **Check JS Syntax Locally:**
  ```powershell
  node -c jam-sync.js; node -c background.js; node -c offscreen.js; node -c pitch-processor.js; node -c popup.js
  ```
