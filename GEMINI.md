# Project Instructions: YouTube Audio Jam

## Architectural Mandates
- **Speed Control:** Manipulate the native HTML5 `<video>` tag's `playbackRate` directly via script injection.
- **Pitch Shifting:** Use the `tabCapture` API to intercept audio. Processing must be done using the **Web Audio API** within an **offscreen document**.
- **Persistence:** All audio processing logic must stay in the `offscreen` document to ensure it continues even when the popup is closed.
- **Manifest Version:** Adhere strictly to **Chrome Manifest V3** standards (service workers, offscreen documents).

## Communication & Workflow Rules
- **Hands-Off Project:** The assistant makes all code updates, fixes, and verification directly without asking the user to edit files or run manual coding steps. The user only tests and confirms.
- **Autonomous Execution:** Proceed through all necessary implementation, DSP, and verification steps autonomously without pausing for step-by-step confirmation. Present a clear summary once the full update is tested and ready.
