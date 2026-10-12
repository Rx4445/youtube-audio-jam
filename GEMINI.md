# Project Instructions: YouTube Audio Jam

## Architectural Mandates
- **Speed Control:** Manipulate the native HTML5 `<video>` tag's `playbackRate` directly via script injection.
- **Pitch Shifting:** Use the `tabCapture` API to intercept audio. Processing must be done using the **Web Audio API** within an **offscreen document**.
- **Persistence:** All audio processing logic must stay in the `offscreen` document to ensure it continues even when the popup is closed.
- **Manifest Version:** Adhere strictly to **Chrome Manifest V3** standards (service workers, offscreen documents).

## Communication Rules
- **One Step at a Time:** Explain everything one step at a time. Do not proceed to the next step until the user confirms they understand the previous one.
