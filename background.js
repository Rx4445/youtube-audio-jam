// Track tabs that currently have active audio capture
const capturedTabs = new Set();

chrome.runtime.onStartup.addListener(() => capturedTabs.clear());
chrome.runtime.onInstalled.addListener(() => capturedTabs.clear());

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

    if (capturedTabs.has(tabId)) {
      sendResponse({ success: true, alreadyCaptured: true });
      return false;
    }

    (async () => {
      try {
        await ensureOffscreenDocument();

        // Forward stream ID to offscreen document with automatic retry for ready state
        const offscreenRes = await sendToOffscreenWithRetry({
          type: 'INIT_AUDIO',
          streamId: streamId,
          tabId: tabId
        });

        if (offscreenRes && offscreenRes.success) {
          capturedTabs.add(tabId);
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
    if (tabId) {
      capturedTabs.delete(tabId);
    }
    chrome.runtime.sendMessage({ type: 'STOP_AUDIO', tabId }).catch(() => {});
    sendResponse({ success: true });
    return false;
  }

  if (message.type === 'CHECK_CAPTURE_STATUS') {
    const isCaptured = (message.tabId && typeof message.tabId === 'number')
      ? capturedTabs.has(message.tabId)
      : false;
    sendResponse({ isCaptured: isCaptured });
    return false;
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

/**
 * Ensures an offscreen document is open for audio processing.
 */
async function ensureOffscreenDocument() {
  if ('hasDocument' in chrome.offscreen) {
    if (await chrome.offscreen.hasDocument()) return;
  } else {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT']
    });
    if (existingContexts.length > 0) return;
  }

  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Captures and applies real-time pitch/speed modifications to tab audio.'
  });
}

// Clean up captured state when a captured tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  if (capturedTabs.has(tabId)) {
    capturedTabs.delete(tabId);
    chrome.runtime.sendMessage({
      type: 'STOP_AUDIO',
      tabId: tabId
    }).catch(() => {});
  }
});
