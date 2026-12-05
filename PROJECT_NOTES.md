# YouTube Audio Jam - Project Memory & Architecture Guide

This document captures the complete architectural blueprint, key technical decisions, bugs solved, and critical Chrome Extension Manifest V3 rules learned during development.

---

## 1. High-Level Architecture Overview

The extension modulates YouTube audio in real time with two independent controls:
1. **Speed Modulation (0.50x – 2.00x, 0.01 step)**
2. **Pitch Modulation (0.50x – 2.00x, 0.01 step)**

```
┌────────────────────────────────────────────────────────────────────────┐
│                              POPUP (popup.js)                          │
│ - Direct user gesture handler (click / slide)                         │
│ - Injects video.playbackRate into active YouTube tab                   │
│ - Obtains tabCapture streamId synchronously via user gesture           │
│ - Relays pitch changes and state to Background / Offscreen             │
└──────────────────┬─────────────────────────────────┬───────────────────┘
                   │                                 │
                   │ (Script Injection)              │ (START_CAPTURE + streamId)
                   ▼                                 ▼
┌──────────────────────────────────────┐  ┌──────────────────────────────┐
│        YOUTUBE TAB (DOM)             │  │   SERVICE WORKER             │
│ - HTML5 <video> elements             │  │   (background.js)            │
│ - playbackRate & defaultPlaybackRate │  │ - Ensures offscreen document │
└──────────────────────────────────────┘  │ - Tracks active tab sessions │
                                          │ - Tab removal lifecycle cleanup│
                                          └──────────────┬───────────────┘
                                                         │
                                                         │ (INIT_AUDIO)
                                                         ▼
                                          ┌──────────────────────────────┐
                                          │     OFFSCREEN DOCUMENT       │
                                          │     (offscreen.js)           │
                                          │ - Consumes streamId via      │
                                          │   getUserMedia               │
                                          │ - AudioContext graph routing │
                                          └──────────────┬───────────────┘
                                                         │
                                                         │ (Audio Graph)
                                                         ▼
                                          ┌──────────────────────────────┐
                                          │   AUDIOWORKLET DSP           │
                                          │   (pitch-processor.js)       │
                                          │ - Dual-pointer ring buffer   │
                                          │ - Fractional interpolation   │
                                          │ - Slew parameter smoothing   │
                                          │ - Stereo output routing      │
                                          └──────────────┬───────────────┘
                                                         │
                                                         ▼
                                                    [Speakers]
```

---

## 2. Core Components & Their Exact Roles

### A. `manifest.json` (Chrome Manifest V3)
- **Permissions**:
  - `tabCapture`: Intercepts tab audio as a stream token.
  - `activeTab`: Grants temporary host permission on user action.
  - `tabs`: Essential for reliable tab querying (`lastFocusedWindow`) without returning `undefined`.
  - `offscreen`: Grants creation and control of offscreen documents.
  - `scripting`: Injects DOM scripts into YouTube to alter `<video.playbackRate>`.
  - `storage`: Persists slider values in `chrome.storage.local`.
- **Host Permissions**: `*://*.youtube.com/*`, `*://youtube.com/*`, `*://youtu.be/*`.
- **Web Accessible Resources**: `pitch-processor.js` (needed for worklet module import).

### B. `popup.html` & `popup.js` (User Interface)
- **Sliders**: `min="0.5"` to `max="2.0"` with `step="0.01"`.
- **Active Tab Discovery**: Uses `chrome.tabs.query({ active: true, lastFocusedWindow: true })` (see Pitfall #1 below).
- **Speed Injection**: Injects directly via `chrome.scripting.executeScript({ target: { tabId, allFrames: true } })`.
- **Capture Initiation**: Invokes `chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id })` **directly inside the user click listener** to satisfy Chrome's user gesture security requirement.

### C. `background.js` (Service Worker Coordinator)
- **Lifecycle Management**: Tracks active captures in `capturedTabs` (Set). Clears on extension startup/install.
- **Offscreen Document Ensure**: Checks `chrome.offscreen.hasDocument()` (or `getContexts`) and spawns `offscreen.html` with reason `USER_MEDIA`.
- **Robust Message Retry**: Sends `INIT_AUDIO` with exponential/tick retries while the offscreen document is loading.
- **Tab Closure Cleanup**: Listens to `chrome.tabs.onRemoved` to send `STOP_AUDIO` and delete state.

### D. `offscreen.html` & `offscreen.js` (Persistent Audio Pipeline)
- Runs invisibly in the background so audio processing continues even when the popup closes.
- Consumes the `streamId` using:
  ```javascript
  navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  });
  ```
- Creates an `AudioContext`, loads `pitch-processor.js` via `audioContext.audioWorklet.addModule()`.
- Explicitly configures stereo output (`outputChannelCount: [2]`) so audio is heard in both ears.
- Explicitly calls `audioContext.resume()` to bypass autoplay policy suspension.

### E. `pitch-processor.js` (AudioWorklet DSP Engine)
- Implements a **dual-tap circular delay line granular pitch shifter**:
  - Buffer size: 8192 samples (power of 2).
  - Grain size: 2048 samples (~43ms at 48kHz).
  - Tap 1 and Tap 2 are offset by 1024 samples (`halfGrain`).
  - Triangular crossfade weights ensure equal-power transition when pointers wrap around.
- **Stereo Support**: Processes Left and Right delay buffers independently. If the source input is mono, it duplicates to the Right channel so both earcups output sound.

---

## 3. Major Pitfalls Discovered & Solved

### Pitfall 1: Service Worker Cannot Call `tabCapture.getMediaStreamId`
- **Symptom**: Clicking "Enable Audio Control" did nothing, or threw `Extension has not been invoked for the current page`.
- **Root Cause**: In Manifest V3, `chrome.tabCapture.getMediaStreamId()` requires an active **User Gesture**. An asynchronous message (`chrome.runtime.onMessage`) in a Service Worker does not carry the user gesture.
- **Solution**: Call `chrome.tabCapture.getMediaStreamId()` directly inside `popup.js` in the click event handler. Pass the generated `streamId` string to `background.js`.

### Pitfall 2: `currentWindow: true` In Extension Popup Returns `undefined`
- **Symptom**: Popup sliders and buttons silently did nothing.
- **Root Cause**: An extension popup is technically its own window. Querying `{ active: true, currentWindow: true }` sometimes returns the popup container itself (0 tabs), causing `tab` to be `undefined`.
- **Solution**: Query `{ active: true, lastFocusedWindow: true }`. This ignores the popup container and targets the active browser window the user was interacting with.

### Pitfall 3: Bitwise Mask Truncation (`& mask`) Disabling Audio Interpolation
- **Symptom**: Gritty, aliased distortion or robotic artifacts when shifting pitch.
- **Root Cause**:
  ```javascript
  // BUGGY:
  const readPos1 = (writeIdx - tap1Delay + 65536) & mask;
  const idx1A = Math.floor(readPos1);
  const frac1 = readPos1 - idx1A; // ALWAYS 0.0 because bitwise '&' forces integer truncation!
  ```
- **Solution**: Keep floating-point precision during modular wrap-around, and only apply `& mask` to the integer sample indices:
  ```javascript
  let readPos1 = writeIdx - tap1Delay;
  while (readPos1 < 0) readPos1 += bufferSize;
  while (readPos1 >= bufferSize) readPos1 -= bufferSize;

  const idx1A = Math.floor(readPos1);
  const frac1 = readPos1 - idx1A; // True fractional value between 0.0 and 1.0
  const idx1B = (idx1A + 1) & mask;
  ```

### Pitfall 4: Zipper Noise During Slider Movement
- **Symptom**: Audio clicks and pops when dragging the pitch slider rapidly.
- **Root Cause**: Abrupt step changes in pitch ratio across 128-sample audio blocks.
- **Solution**: Added parameter slewing (smooth low-pass filter) inside the audio sample loop:
  ```javascript
  currentRatio += (targetRatio - currentRatio) * 0.002;
  ```

### Pitfall 5: Nested Repository Clones
- **Symptom**: Changes made to code had no effect because Chrome loaded the root folder while an accidental nested clone `youtube-audio-jam/youtube-audio-jam/` held the newer code.
- **Solution**: Consolidated all latest code into the root directory and stripped the nested duplicate directory.

---

## 4. Key Developer Commands

- **Syntax Validation**:
  ```powershell
  node -c background.js offscreen.js pitch-processor.js popup.js
  ```
- **Reloading the Extension**:
  1. Open `chrome://extensions/`.
  2. Click the **Reload (🔄)** icon on "YouTube Audio Jam".
  3. Reload any active YouTube video tab.
