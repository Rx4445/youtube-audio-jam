# YouTube Audio Jam & Sync - Progress Log

## Objective
Build a Chrome Extension with two core features:
1. Real-time pitch and speed modulation on streaming YouTube audio.
2. Synchronized shared listening rooms ("Spotify Jam" feature for YouTube).

---

## Architecture Overview
Because YouTube runs in an isolated `<iframe>` / sandboxed player, changing audio properties requires:
- **Speed:** Manipulated directly via the native HTML5 `<video>` tag (`playbackRate`) via `chrome.scripting.executeScript`.
- **Pitch:** Requires capturing tab audio via Chrome APIs (`chrome.tabCapture.getMediaStreamId`) and routing it through a digital signal processor (Web Audio API `AudioWorkletNode`) in an offscreen document.

---

## Files & Implementation Status

### 1. `manifest.json` (Extension Configuration)
- **Manifest Version:** V3.
- **Permissions:** `tabCapture`, `activeTab`, `offscreen`, `scripting`, `storage`.
- **Host Permissions:** `*://*.youtube.com/*`.
- **Web Accessible Resources:** `pitch-processor.js`.
- **Components:** `background.js` (service worker), `popup.html` (action popup).

### 2. `popup.html` & `popup.js` (User Interface)
- "Enable/Disable Audio Control" toggle with real-time capture state detection.
- Speed slider (0.50x to 2.00x, 0.01 step).
- Pitch slider (0.50x to 2.00x, 0.01 step).
- "Reset to Normal" button.
- Value persistence using `chrome.storage.local`.

### 3. `background.js` (Service Worker Coordinator)
- Listens for `START_CAPTURE`, `STOP_CAPTURE`, `CHECK_CAPTURE_STATUS`, and `SET_PITCH`.
- Requests `tabCapture` stream tokens and verifies offscreen document lifecycle.
- Handles tab closure cleanup (`chrome.tabs.onRemoved`) and dispatches `STOP_AUDIO`.

### 4. `offscreen.html` & `offscreen.js` (Audio Engine Core)
- Persistent audio processing environment without visible UI.
- Captures tab audio with `navigator.mediaDevices.getUserMedia`.
- Connects `MediaStreamAudioSourceNode` -> `AudioWorkletNode` (`pitch-processor`) -> `AudioDestinationNode`.
- Supports clean tear-down and re-initialization.

### 5. `pitch-processor.js` (AudioWorklet DSP)
- Runs within `AudioWorkletGlobalScope`.
- Crossfaded dual-pointer ring-buffer resampling for artifact-free pitch modulation.
- Accurate fractional linear interpolation (bug free, no integer truncation).
- Parameter smoothing to eliminate zipper noise when dragging sliders.
- Stereo support: passes both left and right audio channels to speakers/headphones.

---

## Completed Fixes
- [x] Consolidated root directory and removed conflicting nested clone.
- [x] Resolved bitwise mask truncation bug in `pitch-processor.js` to restore true fractional linear interpolation.
- [x] Added parameter slewing in `pitch-processor.js` to eliminate audio clicks/zipper noise during pitch shifts.
- [x] Added capture toggle (Enable/Disable) and reset controls in `popup.html` / `popup.js`.
- [x] Verified Manifest V3 compliance with `tabCapture`, `offscreen`, and `audioWorklet`.
