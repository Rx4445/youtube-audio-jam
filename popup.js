document.addEventListener('DOMContentLoaded', async () => {
  const captureBtn = document.getElementById('captureBtn');
  const speedSlider = document.getElementById('speed');
  const pitchSlider = document.getElementById('pitch');
  const speedVal = document.getElementById('speedVal');
  const pitchVal = document.getElementById('pitchVal');

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) {
    chrome.runtime.sendMessage({ type: 'CHECK_CAPTURE_STATUS', tabId: tab.id }, (response) => {
      if (response && response.isCaptured) {
        captureBtn.textContent = 'Audio Control Active';
        captureBtn.disabled = true;
      }
    });
  }

  speedSlider.addEventListener('input', async (e) => {
    const rate = parseFloat(e.target.value);
    speedVal.textContent = rate.toFixed(2);

    if (tab && tab.id) {
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (playbackRate) => {
          const video = document.querySelector('video');
          if (video) video.playbackRate = playbackRate;
        },
        args: [rate]
      });
    }
  });

  pitchSlider.addEventListener('input', (e) => {
    const pitchMultiplier = parseFloat(e.target.value);
    pitchVal.textContent = pitchMultiplier.toFixed(2);

    chrome.runtime.sendMessage({
      type: 'SET_PITCH',
      pitchMultiplier: pitchMultiplier
    });
  });

  captureBtn.addEventListener('click', async () => {
    if (tab && tab.id && !captureBtn.disabled) {
      captureBtn.textContent = 'Audio Control Active';
      captureBtn.disabled = true;

      chrome.runtime.sendMessage({
        type: 'START_CAPTURE',
        tabId: tab.id
      });
    }
  });
});