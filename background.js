importScripts('jam-sync.js');

// Track tabs that currently have active audio capture (mirrored in chrome.storage.session for SW restarts)
const capturedTabs = new Set();
let tabsLoadedPromise = null;

// Jam Room synchronization state
const jamClient = new JamMqttClient();
let jamTabId = null;
let jamSeq = 0;
let jamHeartbeatTimer = null;
let jamQueue = [];
let jamQueueIdx = null;
let lastHostSnapshotKey = '';
let lastGuestHostId = '';
let lastGuestSeq = -1;
let pendingGuestState = null;

function extractYouTubeIdFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    const v = u.searchParams.get('v');
    if (v) return v;
  } catch (_) {}
  return null;
}

async function readTabVideoState(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const videoId = extractYouTubeIdFromUrl(tab.url || '');
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const v = document.querySelector('video');
        if (!v) return null;
        return {
          currentTime: v.currentTime || 0,
          isPlaying: !v.paused && !v.ended,
          title: document.title.replace(/ - YouTube$/, '')
        };
      }
    });
    const info = results?.[0]?.result;
    if (!videoId || !info) return null;
    return {
      videoId,
      title: info.title || 'YouTube',
      channel: 'YouTube',
      currentTime: info.currentTime,
      isPlaying: info.isPlaying
    };
  } catch (_) {
    return null;
  }
}

async function publishChromeHostState(force = false) {
  if (jamClient.role !== 'host' || !jamTabId) return;
  const vState = await readTabVideoState(jamTabId);
  if (!vState) return;

  const stored = await chrome.storage.local.get(['speed', 'pitch']);
  const speed = typeof stored.speed === 'number' ? stored.speed : 1.0;
  const pitch = typeof stored.pitch === 'number' ? stored.pitch : 1.0;

  const key = `${vState.videoId}|${vState.isPlaying}|${speed.toFixed(2)}|${pitch.toFixed(2)}`;
  if (!force && !vState.isPlaying && key === lastHostSnapshotKey) return;
  lastHostSnapshotKey = key;

  jamSeq += 1;
  jamClient.publishState({
    hostId: jamClient.clientId,
    seq: jamSeq,
    videoId: vState.videoId,
    title: vState.title,
    channel: vState.channel,
    durationText: '',
    thumbnailURL: `https://i.ytimg.com/vi/${vState.videoId}/hqdefault.jpg`,
    queue: jamQueue,
    currentQueueIndex: jamQueueIdx,
    isPlaying: vState.isPlaying,
    position: vState.currentTime,
    sentAtMs: Date.now(),
    speed,
    pitch,
    ended: false
  });
}

async function applyGuestJamState(state, bypassSeqCheck = false) {
  if (jamClient.role !== 'guest' || !jamTabId) return;
  if (state.hostId !== lastGuestHostId) {
    lastGuestHostId = state.hostId;
    lastGuestSeq = -1;
  }
  if (!bypassSeqCheck && typeof state.seq === 'number' && state.seq <= lastGuestSeq) return;
  lastGuestSeq = state.seq || 0;
  pendingGuestState = state;

  const speed = typeof state.speed === 'number' ? state.speed : 1.0;
  const pitch = typeof state.pitch === 'number' ? state.pitch : 1.0;
  await chrome.storage.local.set({ speed, pitch });

  await ensureCapturedTabsLoaded();
  const isCaptured = capturedTabs.has(jamTabId);
  const { preservesPitch, effectivePitch } = computeAudioRouting(speed, pitch, isCaptured);
  if (isCaptured) {
    await syncVideoGuard(jamTabId, speed, preservesPitch, true);
    chrome.runtime.sendMessage({
      type: 'SET_PITCH',
      pitchRatio: effectivePitch,
      pitchMultiplier: effectivePitch,
      fromBackground: true
    }).catch(() => {});
  } else {
    // Even without tabCapture, apply varispeed when speed==pitch or speed alone
    const uncapturedKeepPitch = Math.abs(pitch - speed) >= 0.005 || Math.abs(pitch - 1.0) < 0.005;
    await syncVideoGuard(jamTabId, speed, uncapturedKeepPitch, true);
  }

  if (!state.videoId) return;

  try {
    const tab = await chrome.tabs.get(jamTabId);
    const curId = extractYouTubeIdFromUrl(tab.url || '');
    if (curId !== state.videoId) {
      await chrome.tabs.update(jamTabId, { url: `https://www.youtube.com/watch?v=${state.videoId}` });
      return;
    }

    const hostNowMs = Date.now() + jamClient.clockOffsetMs;
    const elapsedSec = state.isPlaying ? Math.max(0, (hostNowMs - state.sentAtMs) / 1000) * speed : 0;
    const targetPos = Math.max(0, (state.position || 0) + elapsedSec);

    await chrome.scripting.executeScript({
      target: { tabId: jamTabId },
      func: (pos, shouldPlay) => {
        const v = document.querySelector('video');
        if (!v) return;
        if (Math.abs(v.currentTime - pos) > 0.65) {
          v.currentTime = pos;
        }
        if (shouldPlay && v.paused) {
          v.play().catch(() => {});
        } else if (!shouldPlay && !v.paused) {
          v.pause();
        }
      },
      args: [targetPos, !!state.isPlaying]
    });
  } catch (_) {}
}

jamClient.onState = (state) => {
  applyGuestJamState(state);
};
jamClient.onGuestEnqueue = (track) => {
  if (!track || !track.id) return;
  jamQueue.push({ id: crypto.randomUUID(), track });
  publishChromeHostState(true);
};
jamClient.onHostEnded = () => {
  pendingGuestState = null;
};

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
      if (jamClient.role === 'host') {
        setTimeout(() => publishChromeHostState(true), 50);
      }
    }
    return false;
  }

  if (message.type === 'JAM_HOST') {
    jamTabId = message.tabId || jamTabId;
    jamSeq = 0;
    jamQueue = [];
    jamQueueIdx = null;
    lastHostSnapshotKey = '';
    const code = jamClient.startHosting();
    clearInterval(jamHeartbeatTimer);
    jamHeartbeatTimer = setInterval(() => publishChromeHostState(false), 3000);
    setTimeout(() => publishChromeHostState(true), 600);
    sendResponse({ role: jamClient.role, roomCode: code, status: jamClient.status });
    return false;
  }

  if (message.type === 'JAM_JOIN') {
    jamTabId = message.tabId || jamTabId;
    lastGuestHostId = '';
    lastGuestSeq = -1;
    pendingGuestState = null;
    clearInterval(jamHeartbeatTimer);
    jamHeartbeatTimer = null;
    jamClient.joinRoom(message.code);
    sendResponse({ role: jamClient.role, roomCode: jamClient.roomCode, status: jamClient.status });
    return false;
  }

  if (message.type === 'JAM_LEAVE') {
    clearInterval(jamHeartbeatTimer);
    jamHeartbeatTimer = null;
    pendingGuestState = null;
    jamClient.leaveOrEnd();
    sendResponse({ role: jamClient.role, roomCode: '', status: jamClient.status });
    return false;
  }

  if (message.type === 'JAM_STATUS') {
    sendResponse({ role: jamClient.role, roomCode: jamClient.roomCode, status: jamClient.status });
    return false;
  }

  if (message.type === 'JAM_SYNC_NOW') {
    if (jamClient.role === 'host') {
      publishChromeHostState(true);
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
    if (jamClient.role === 'guest' && jamTabId === tabId && pendingGuestState && changeInfo.status === 'complete') {
      const st = pendingGuestState;
      setTimeout(() => applyGuestJamState(st, true), 500);
    } else if (jamClient.role === 'host' && jamTabId === tabId) {
      setTimeout(() => publishChromeHostState(true), 800);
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
