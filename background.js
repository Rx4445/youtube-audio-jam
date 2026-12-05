// Track tabs that currently have active audio capture (mirrored in chrome.storage.session for SW restarts)
const capturedTabs = new Set();
let tabsLoadedPromise = null;

async function ensureCapturedTabsLoaded() {
  if (!tabsLoadedPromise) {
    tabsLoadedPromise = (async () => {
      try {
        if (chrome.storage.session) {
          const data = await chrome.storage.session.get(['capturedTabIds']);
          if (Array.isArray(data.capturedTabIds)) {
            data.capturedTabIds.forEach((id) => capturedTabs.add(id));
          }
        }
      } catch (_) {}
    })();
  }
  await tabsLoadedPromise;
}

async function saveCapturedTabs() {
  try {
    if (chrome.storage.session) {
      await chrome.storage.session.set({ capturedTabIds: Array.from(capturedTabs) });
    }
  } catch (_) {}
}

chrome.runtime.onStartup.addListener(() => {
  capturedTabs.clear();
  saveCapturedTabs();
});
chrome.runtime.onInstalled.addListener(() => {
  capturedTabs.clear();
  saveCapturedTabs();
});

function computeAudioRouting(speed, pitch, captureActive) {
  if (!captureActive || Math.abs(pitch - 1.0) < 1e-4) {
    return { preservesPitch: true, effectivePitch: 1.0 };
  }
  if (Math.abs(speed - 1.0) < 1e-4) {
    return { preservesPitch: true, effectivePitch: pitch };
  }
  const ratio = pitch / speed;
  if (ratio >= 0.5 && ratio <= 2.0) {
    return { preservesPitch: false, effectivePitch: ratio };
  }
  return { preservesPitch: true, effectivePitch: pitch };
}

/**
 * Installs or updates a resilient <video> guard in the captured tab so YouTube
 * autoplay/next-video transitions cannot reset playbackRate or preservesPitch.
 */
async function syncVideoGuard(tabId, speed, preservesPitch, active) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (targetSpeed, targetPreservesPitch, isActive) => {
        window.__ytAudioJamTarget = {
          speed: targetSpeed,
          preservesPitch: targetPreservesPitch
        };
        window.__ytAudioJamActive = isActive;

        const applyToVideo = (video) => {
          if (!video || window.__ytAudioJamApplying) return;
          window.__ytAudioJamApplying = true;
          try {
            if (!window.__ytAudioJamActive) {
              if (video.preservesPitch !== true) {
                video.preservesPitch = true;
                video.webkitPreservesPitch = true;
              }
              return;
            }
            const t = window.__ytAudioJamTarget;
            if (Math.abs(video.playbackRate - t.speed) > 1e-4) {
              video.playbackRate = t.speed;
            }
            if (Math.abs(video.defaultPlaybackRate - t.speed) > 1e-4) {
              video.defaultPlaybackRate = t.speed;
            }
            if (video.preservesPitch !== t.preservesPitch) {
              video.preservesPitch = t.preservesPitch;
              video.webkitPreservesPitch = t.preservesPitch;
            }
          } finally {
            window.__ytAudioJamApplying = false;
          }
        };

        if (!window.__ytAudioJamWatchedVideos) {
          window.__ytAudioJamWatchedVideos = new WeakSet();
        }

        const bindVideo = (video) => {
          applyToVideo(video);
          if (window.__ytAudioJamWatchedVideos.has(video)) return;
          window.__ytAudioJamWatchedVideos.add(video);

          const onVideoEvent = () => {
            if (window.__ytAudioJamActive) {
              applyToVideo(video);
            }
          };
          ['loadedmetadata', 'play', 'playing', 'emptied', 'durationchange', 'ratechange'].forEach((evt) => {
            video.addEventListener(evt, onVideoEvent, true);
          });
        };

        document.querySelectorAll('video').forEach(bindVideo);

        if (!window.__ytAudioJamObserver && document.documentElement) {
          window.__ytAudioJamObserver = new MutationObserver(() => {
            if (!window.__ytAudioJamActive) return;
            document.querySelectorAll('video').forEach(bindVideo);
          });
          window.__ytAudioJamObserver.observe(document.documentElement, {
            childList: true,
            subtree: true
          });
        }
      },
      args: [speed, preservesPitch, active]
    });
  } catch (_) {}
}

async function syncCapturedTabFromStorage(tabId) {
  await ensureCapturedTabsLoaded();
  if (!capturedTabs.has(tabId)) return;

  const stored = await chrome.storage.local.get(['speed', 'pitch']);
  const speed = typeof stored.speed === 'number' ? stored.speed : 1.0;
  const pitch = typeof stored.pitch === 'number' ? stored.pitch : 1.0;
  const { preservesPitch, effectivePitch } = computeAudioRouting(speed, pitch, true);

  await syncVideoGuard(tabId, speed, preservesPitch, true);
  chrome.runtime.sendMessage({
    type: 'SET_PITCH',
    pitchRatio: effectivePitch,
    pitchMultiplier: effectivePitch,
    fromBackground: true
  }).catch(() => {});
}

// Handle messages from popup or offscreen
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'START_CAPTURE') {
    const tabId = message.tabId;
    const streamId = message.streamId;

    if (!tabId || typeof tabId !== 'number' || !streamId) {
      sendResponse({ success: false, error: 'Invalid tab ID or stream ID' });
      return false;
    }

    (async () => {
      try {
        await ensureCapturedTabsLoaded();
        if (capturedTabs.has(tabId) && await hasOffscreenDocument()) {
          await syncCapturedTabFromStorage(tabId);
          sendResponse({ success: true, alreadyCaptured: true });
          return;
        }

        await ensureOffscreenDocument();

        // Forward stream ID to offscreen document with automatic retry for ready state
        const offscreenRes = await sendToOffscreenWithRetry({
          type: 'INIT_AUDIO',
          streamId: streamId,
          tabId: tabId
        });

        if (offscreenRes && offscreenRes.success) {
          capturedTabs.add(tabId);
          await saveCapturedTabs();
          await syncCapturedTabFromStorage(tabId);
          sendResponse({ success: true });
        } else {
          sendResponse({ success: false, error: offscreenRes?.error || 'Offscreen initialization failed' });
        }
      } catch (err) {
        console.error('Error starting audio capture in background:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();

    return true; // Keep message channel open for async response
  }

  if (message.type === 'STOP_CAPTURE') {
    const tabId = message.tabId;
    (async () => {
      await ensureCapturedTabsLoaded();
      if (tabId) {
        capturedTabs.delete(tabId);
        await saveCapturedTabs();
        await syncVideoGuard(tabId, 1.0, true, false);
      }
      chrome.runtime.sendMessage({ type: 'STOP_AUDIO', tabId }).catch(() => {});
      sendResponse({ success: true });
    })();
    return true;
  }

  if (message.type === 'CHECK_CAPTURE_STATUS') {
    (async () => {
      await ensureCapturedTabsLoaded();
      let isCaptured = (message.tabId && typeof message.tabId === 'number')
        ? capturedTabs.has(message.tabId)
        : false;
      if (isCaptured && !(await hasOffscreenDocument())) {
        capturedTabs.delete(message.tabId);
        await saveCapturedTabs();
        isCaptured = false;
      }
      sendResponse({ isCaptured });
    })();
    return true;
  }

  // Forward pitch changes to offscreen document
  if (message.type === 'SET_PITCH') {
    if (!message.fromBackground) {
      chrome.runtime.sendMessage({
        type: 'SET_PITCH',
        pitchRatio: message.pitchRatio ?? message.pitchMultiplier,
        pitchMultiplier: message.pitchMultiplier ?? message.pitchRatio,
        fromBackground: true
      }).catch(() => {});
    }
    return false;
  }
});

// Re-apply speed, preservesPitch, and effectivePitch whenever YouTube autoplays or navigates
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete' && !changeInfo.url) return;
  ensureCapturedTabsLoaded().then(() => {
    if (capturedTabs.has(tabId)) {
      syncCapturedTabFromStorage(tabId);
    }
  });
});

/**
 * Sends a message to the offscreen document with retries while it initializes.
 */
async function sendToOffscreenWithRetry(msg, maxAttempts = 15) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await chrome.runtime.sendMessage(msg);
      if (res !== undefined) return res;
    } catch (_) {
      // Offscreen document is still loading/parsing, wait 100ms
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Offscreen document timed out or did not respond');
}

async function hasOffscreenDocument() {
  if ('hasDocument' in chrome.offscreen) {
    return await chrome.offscreen.hasDocument();
  }
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  return existingContexts.length > 0;
}

/**
 * Ensures an offscreen document is open for audio processing.
 */
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Captures and applies real-time pitch/speed modifications to tab audio.'
  });
}

// Clean up captured state when a captured tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  ensureCapturedTabsLoaded().then(() => {
    if (capturedTabs.has(tabId)) {
      capturedTabs.delete(tabId);
      saveCapturedTabs();
      chrome.runtime.sendMessage({
        type: 'STOP_AUDIO',
        tabId: tabId
      }).catch(() => {});
    }
  });
});
