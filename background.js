const capturedTabs = new Set();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'CHECK_CAPTURE_STATUS') {
    sendResponse({ isCaptured: capturedTabs.has(message.tabId) });
    return true;
  }

  if (message.type === 'START_CAPTURE') {
    if (capturedTabs.has(message.tabId)) {
      sendResponse({ status: 'already_captured' });
      return true;
    }

    (async () => {
      const existingContexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT']
      });

      if (existingContexts.length === 0) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['USER_MEDIA'],
          justification: 'Process tab audio with Web Audio API'
        });
      }

      chrome.tabCapture.getMediaStreamId({ targetTabId: message.tabId }, (streamId) => {
        const err = chrome.runtime.lastError;
        if (err) {
          console.log('Capture error bypassed:', err.message);
          sendResponse({ status: 'error' });
          return;
        }

        if (streamId) {
          capturedTabs.add(message.tabId);
          chrome.runtime.sendMessage({
            type: 'INIT_AUDIO',
            streamId: streamId
          });
          sendResponse({ status: 'started' });
        }
      });
    })();

    return true;
  }

  if (message.type === 'SET_PITCH') {
    chrome.runtime.sendMessage(message);
    sendResponse({ status: 'pitch_sent' });
    return true;
  }
});

// Clear tab status when closed
chrome.tabs.onRemoved.addListener((tabId) => {
  capturedTabs.delete(tabId);
});