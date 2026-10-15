// Track tabs that currently have active audio capture to prevent duplicate errors
const capturedTabs = new Set();

// Handle messages from popup or offscreen
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'START_CAPTURE') {
    const tabId = message.tabId;

    if (capturedTabs.has(tabId)) {
      console.warn(`Tab ${tabId} is already captured.`);
      sendResponse({ success: false, reason: 'already_captured' });
      return;
    }

    // Initiate tab capture
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, async (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        console.error('Failed to get media stream ID:', chrome.runtime.lastError);
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
        return;
      }

      try {
        await ensureOffscreenDocument();
        capturedTabs.add(tabId);

        // Send the stream ID to the offscreen document
        chrome.runtime.sendMessage({
          type: 'INIT_AUDIO',
          streamId: streamId,
          tabId: tabId
        });

        sendResponse({ success: true });
      } catch (err) {
        console.error('Error setting up offscreen audio pipeline:', err);
        sendResponse({ success: false, error: err.message });
      }
    });

    return true; 
  }

  if (message.type === 'CHECK_CAPTURE_STATUS') {
    const isCaptured = capturedTabs.has(message.tabId);
    sendResponse({ isCaptured: isCaptured });
  }

  // Explicitly broadcast pitch changes to all extension contexts (including offscreen)
  if (message.type === 'SET_PITCH') {
    chrome.runtime.sendMessage(message).catch(() => {
      // Catch error if no listener is ready yet
    });
  }
});

async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });

  if (existingContexts.length > 0) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Captures and applies real-time pitch/speed modifications to tab audio.'
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  capturedTabs.delete(tabId);
});