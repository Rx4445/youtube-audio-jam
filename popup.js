document.addEventListener('DOMContentLoaded', async () => {
  const captureBtn = document.getElementById('captureBtn');
  const speedSlider = document.getElementById('speed');
  const pitchSlider = document.getElementById('pitch');
  const speedVal = document.getElementById('speedVal');
  const pitchVal = document.getElementById('pitchVal');
  const resetBtn = document.getElementById('resetBtn');
  const statusMsg = document.getElementById('statusMsg');
  const jamStatus = document.getElementById('jamStatus');
  const jamIdleRow = document.getElementById('jamIdleRow');
  const jamActiveRow = document.getElementById('jamActiveRow');
  const jamHostBtn = document.getElementById('jamHostBtn');
  const jamCodeInput = document.getElementById('jamCodeInput');
  const jamJoinBtn = document.getElementById('jamJoinBtn');
  const jamCodeBadge = document.getElementById('jamCodeBadge');
  const jamCopyBtn = document.getElementById('jamCopyBtn');
  const jamLeaveBtn = document.getElementById('jamLeaveBtn');

  let isCaptured = false;
  let lastPreservesPitch = null;

  /**
   * Computes optimal <video>.preservesPitch and AudioWorklet pitch ratio.
   * When capture is active and both speed & pitch are adjusted within [0.5x, 2.0x],
   * disabling preservesPitch avoids double time-stretching (and is bit-exact varispeed when speed == pitch).
   */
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

  function applyVideoSettings(tabId, speed, preservesPitch, updateSpeedRate, guardActive = isCaptured) {
    lastPreservesPitch = preservesPitch;
    return chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (playbackRate, keepPitch, setRate, activeFlag) => {
        window.__ytAudioJamTarget = {
          speed: playbackRate,
          preservesPitch: keepPitch
        };
        window.__ytAudioJamActive = activeFlag;
        const videos = document.querySelectorAll('video');
        window.__ytAudioJamApplying = true;
        try {
          videos.forEach((video) => {
            video.preservesPitch = keepPitch;
            video.webkitPreservesPitch = keepPitch;
            if (setRate) {
              video.playbackRate = playbackRate;
              video.defaultPlaybackRate = playbackRate;
            }
          });
        } finally {
          window.__ytAudioJamApplying = false;
        }
        return videos.length;
      },
      args: [speed, preservesPitch, updateSpeedRate, guardActive]
    });
  }

  function sendEffectivePitch(effectivePitch) {
    chrome.runtime.sendMessage({
      type: 'SET_PITCH',
      pitchRatio: effectivePitch,
      pitchMultiplier: effectivePitch
    }).catch(() => {});
  }

  /**
   * Helper to reliably get the active browser tab the user is viewing.
   * Checks lastFocusedWindow first, with currentWindow as fallback.
   */
  async function getActiveTab() {
    try {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tabs && tabs.length > 0 && tabs[0].id) return tabs[0];
    } catch (_) {}

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs && tabs.length > 0 && tabs[0].id) return tabs[0];
    } catch (_) {}

    return null;
  }

  // Restore saved slider values from storage
  chrome.storage.local.get(['speed', 'pitch'], (data) => {
    if (data.speed !== undefined) {
      speedSlider.value = data.speed;
      speedVal.textContent = parseFloat(data.speed).toFixed(2);
    }
    if (data.pitch !== undefined) {
      pitchSlider.value = data.pitch;
      pitchVal.textContent = parseFloat(data.pitch).toFixed(2);
    }
  });

  // Check capture state on popup open
  const initialTab = await getActiveTab();
  if (initialTab && initialTab.id) {
    chrome.runtime.sendMessage({ type: 'CHECK_CAPTURE_STATUS', tabId: initialTab.id }, (response) => {
      if (response && response.isCaptured) {
        setCapturedUI(true);
      } else {
        setCapturedUI(false);
      }
    });
  }

  function setCapturedUI(active) {
    isCaptured = active;
    if (active) {
      captureBtn.textContent = 'Disable Audio Control';
      captureBtn.classList.add('btn-active');
      statusMsg.textContent = 'Audio capture active on this tab';
    } else {
      captureBtn.textContent = 'Enable Audio Control';
      captureBtn.classList.remove('btn-active');
      statusMsg.textContent = 'Ready to modulate YouTube audio';
    }
  }

  // Speed Slider Handler
  speedSlider.addEventListener('input', async (e) => {
    const rate = parseFloat(e.target.value);
    const pitch = parseFloat(pitchSlider.value);
    speedVal.textContent = rate.toFixed(2);
    chrome.storage.local.set({ speed: rate });

    const tab = await getActiveTab();
    if (!tab || !tab.id) {
      console.warn('No active tab detected for speed change.');
      return;
    }

    const { preservesPitch, effectivePitch } = computeAudioRouting(rate, pitch, isCaptured);
    applyVideoSettings(tab.id, rate, preservesPitch, true).then((results) => {
      const count = results?.[0]?.result || 0;
      if (count > 0) {
        statusMsg.textContent = `Speed set to ${rate.toFixed(2)}x (${count} video found)`;
      }
    }).catch((err) => {
      console.error('Speed script injection error:', err);
      statusMsg.textContent = 'Speed change error: ' + err.message;
    });

    if (isCaptured) {
      sendEffectivePitch(effectivePitch);
    } else {
      chrome.runtime.sendMessage({ type: 'JAM_SYNC_NOW' }).catch(() => {});
    }
  });

  // Pitch Slider Handler
  pitchSlider.addEventListener('input', async (e) => {
    const pitchMultiplier = parseFloat(e.target.value);
    const rate = parseFloat(speedSlider.value);
    pitchVal.textContent = pitchMultiplier.toFixed(2);
    chrome.storage.local.set({ pitch: pitchMultiplier });

    const { preservesPitch, effectivePitch } = computeAudioRouting(rate, pitchMultiplier, isCaptured);
    if (isCaptured && preservesPitch !== lastPreservesPitch) {
      const tab = await getActiveTab();
      if (tab && tab.id) {
        applyVideoSettings(tab.id, rate, preservesPitch, false).catch(() => {});
      }
    }

    sendEffectivePitch(effectivePitch);

    if (isCaptured) {
      statusMsg.textContent = `Pitch shifted to ${pitchMultiplier.toFixed(2)}x`;
    }
  });

  // Reset Button Handler
  resetBtn.addEventListener('click', async () => {
    speedSlider.value = '1.0';
    speedVal.textContent = '1.00';
    pitchSlider.value = '1.0';
    pitchVal.textContent = '1.00';

    chrome.storage.local.set({ speed: 1.0, pitch: 1.0 });

    const tab = await getActiveTab();
    if (tab && tab.id) {
      applyVideoSettings(tab.id, 1.0, true, true).catch(() => {});
    }

    sendEffectivePitch(1.0);
    chrome.runtime.sendMessage({ type: 'JAM_SYNC_NOW' }).catch(() => {});

    statusMsg.textContent = 'Speed and Pitch reset to 1.00x';
  });

  // Toggle Capture Button Handler
  captureBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) {
      statusMsg.textContent = 'Error: Cannot detect active tab.';
      return;
    }

    if (isCaptured) {
      // Stop capture and restore native speed-only pitch preservation
      captureBtn.textContent = 'Disabling...';
      applyVideoSettings(tab.id, parseFloat(speedSlider.value), true, false, false).catch(() => {});
      chrome.runtime.sendMessage({
        type: 'STOP_CAPTURE',
        tabId: tab.id
      }, () => {
        setCapturedUI(false);
      });
    } else {
      // Start capture: MUST invoke getMediaStreamId directly within the user gesture click!
      captureBtn.textContent = 'Activating Audio Control...';
      statusMsg.textContent = 'Capturing tab audio stream...';

      chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (streamId) => {
        if (chrome.runtime.lastError || !streamId) {
          const errorMsg = chrome.runtime.lastError ? chrome.runtime.lastError.message : 'No stream ID generated';
          console.error('getMediaStreamId failed:', errorMsg);
          statusMsg.textContent = 'Capture failed: ' + errorMsg;
          setCapturedUI(false);
          return;
        }

        console.log('Obtained stream ID from user gesture:', streamId);
        statusMsg.textContent = 'Initializing audio engine...';

        // Send stream ID to background coordinator to start offscreen pipeline
        chrome.runtime.sendMessage({
          type: 'START_CAPTURE',
          tabId: tab.id,
          streamId: streamId
        }, (response) => {
          if (response && response.success) {
            setCapturedUI(true);
            const rate = parseFloat(speedSlider.value);
            const pitch = parseFloat(pitchSlider.value);
            const { preservesPitch, effectivePitch } = computeAudioRouting(rate, pitch, true);
            applyVideoSettings(tab.id, rate, preservesPitch, true).catch(() => {});
            sendEffectivePitch(effectivePitch);
          } else {
            const err = response?.error || 'Audio setup failed';
            console.error('Audio capture setup failed:', err);
            statusMsg.textContent = 'Setup failed: ' + err;
            setCapturedUI(false);
          }
        });
      });
    }
  });

  function renderJamUI(info) {
    if (!info || info.role === 'none') {
      jamStatus.textContent = info?.status || 'Offline';
      jamIdleRow.style.display = 'flex';
      jamActiveRow.style.display = 'none';
    } else {
      jamStatus.textContent = info.status || (info.role === 'host' ? 'Hosting' : 'Synced');
      jamCodeBadge.textContent = info.roomCode || '------';
      jamLeaveBtn.textContent = info.role === 'host' ? 'End' : 'Leave';
      jamIdleRow.style.display = 'none';
      jamActiveRow.style.display = 'flex';
    }
  }

  chrome.runtime.sendMessage({ type: 'JAM_STATUS' }, (res) => renderJamUI(res));
  const jamPoll = setInterval(() => {
    chrome.runtime.sendMessage({ type: 'JAM_STATUS' }, (res) => renderJamUI(res));
  }, 1200);
  window.addEventListener('unload', () => clearInterval(jamPoll));

  jamHostBtn.addEventListener('click', async () => {
    const tab = await getActiveTab();
    chrome.runtime.sendMessage({ type: 'JAM_HOST', tabId: tab?.id }, (res) => renderJamUI(res));
  });

  jamJoinBtn.addEventListener('click', async () => {
    const code = jamCodeInput.value.trim().toUpperCase();
    if (!code) return;
    const tab = await getActiveTab();
    chrome.runtime.sendMessage({ type: 'JAM_JOIN', tabId: tab?.id, code }, (res) => renderJamUI(res));
  });

  jamLeaveBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'JAM_LEAVE' }, (res) => renderJamUI(res));
  });

  jamCopyBtn.addEventListener('click', () => {
    navigator.clipboard?.writeText(jamCodeBadge.textContent || '').catch(() => {});
    jamCopyBtn.textContent = 'Copied!';
    setTimeout(() => { jamCopyBtn.textContent = 'Copy'; }, 1200);
  });
});
