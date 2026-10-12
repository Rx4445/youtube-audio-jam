\# YouTube Audio Jam \& Sync - Progress Log



\## Objective

Build a Chrome Extension with two core features:

1\. Real-time pitch and speed modulation on streaming YouTube audio.

2\. Synchronized shared listening rooms ("Spotify Jam" feature for YouTube).



\---



\## Architecture Overview

Because YouTube runs in an isolated `<iframe>` / sandboxed player, changing audio properties requires:

\- \*\*Speed:\*\* Manipulated directly via the native HTML5 `<video>` tag (`playbackRate`).

\- \*\*Pitch:\*\* Requires capturing tab audio via Chrome APIs (`tabCapture`) and routing it through a digital signal processor (Web Audio API) in an offscreen document.



\---



\## Files Created \& Their Roles



\### 1. `manifest.json` (Extension Configuration)

\- \*\*Manifest Version:\*\* V3.

\- \*\*Key Permissions:\*\*

&#x20; - `tabCapture`: Allows intercepting tab audio.

&#x20; - `offscreen`: Allows running background audio processing without an open tab or visible window.

&#x20; - `scripting`: Allows injecting code directly into YouTube to manipulate `<video>`.

\- \*\*Components Registered:\*\*

&#x20; - Background Service Worker: `background.js`.

&#x20; - Default Action Popup: `popup.html`.



\### 2. `popup.html` \& `popup.js` (User Interface)

\- \*\*UI Elements:\*\*

&#x20; - "Enable Audio Control" button (`captureBtn`).

&#x20; - Speed slider (Range: 0.5x to 2.0x).

&#x20; - Pitch slider (Range: -12 to +12 semitones).

\- \*\*Current Logic:\*\*

&#x20; - Updates numeric displays dynamically on slider input.

&#x20; - Injects `video.playbackRate = playbackRate` into the active tab via `chrome.scripting.executeScript` for real-time speed adjustment.

&#x20; - Sends a `START\_CAPTURE` message to `background.js` when clicking the capture button.



\### 3. `background.js` (Service Worker Coordinator)

\- Listens for `START\_CAPTURE` messages from `popup.js`.

\- Checks if an offscreen document already exists; creates `offscreen.html` if missing.

\- Calls `chrome.tabCapture.getMediaStreamId()` to generate a secure stream token for the active tab.

\- Dispatches `INIT\_AUDIO` with the stream ID to `offscreen.js`.



\### 4. `offscreen.html` \& `offscreen.js` (Audio Engine Core)

\- Invisible document designed to persist audio processing even when the popup closes.

\- Listens for `INIT\_AUDIO` and passes the stream ID into `navigator.mediaDevices.getUserMedia()`.

\- Initializes an `AudioContext` and connects the stream to the destination (currently working as a raw pass-through).



\---



\## Current Status

\- \[x] Extension loads in Developer Mode on Chrome without errors.

\- \[x] Popup displays UI controls properly.

\- \[x] Speed adjustment works on live YouTube videos via DOM script injection.

\- \[x] Tab audio capture stream passes through cleanly to audio output.

\- \[ ] Pitch shifting algorithm / Web Audio DSP node wired to the captured stream.

\- \[ ] WebSocket / real-time synchronization layer for multi-user Jam sessions.



\---



\## Next Steps

1\. Finish explaining the communication bridge between `background.js` and `offscreen.js`.

2\. Implement the pitch-shifting DSP engine (Phase Vocoder / Web Audio node) in `offscreen.js` and link it to the pitch slider in `popup.js`.

3\. Design the Spotify Jam room state synchronization.

