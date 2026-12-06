const queryInput = document.getElementById('queryInput');
const searchForm = document.getElementById('searchForm');
const thumbImg = document.getElementById('thumbImg');
const trackTitle = document.getElementById('trackTitle');
const trackChannel = document.getElementById('trackChannel');
const curTimeEl = document.getElementById('curTime');
const durTimeEl = document.getElementById('durTime');
const seekBar = document.getElementById('seekBar');
const playBtn = document.getElementById('playBtn');
const back15Btn = document.getElementById('back15Btn');
const fwd15Btn = document.getElementById('fwd15Btn');
const linkToggle = document.getElementById('linkToggle');
const speedSlider = document.getElementById('speedSlider');
const pitchSlider = document.getElementById('pitchSlider');
const speedVal = document.getElementById('speedVal');
const pitchVal = document.getElementById('pitchVal');
const resetBtn = document.getElementById('resetBtn');
const statusMsg = document.getElementById('statusMsg');
const engineBadge = document.getElementById('engineBadge');
const resultsCard = document.getElementById('resultsCard');
const resultsList = document.getElementById('resultsList');
const audioPlayer = document.getElementById('audioPlayer');
const bgAnchor = document.getElementById('bgAnchor');

let audioContext = null;
let mediaSourceNode = null;
let pitchNode = null;
let workletReady = false;
let currentTrack = null;
let isSeeking = false;
let anchorReady = false;

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

/**
 * Generates a tiny 1-second silent WAV blob for the iOS lock-screen background anchor.
 */
function ensureBackgroundAnchor() {
  if (anchorReady) return;
  anchorReady = true;
  const sampleRate = 8000;
  const numSamples = sampleRate;
  const buf = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buf);
  const writeStr = (o, str) => { for (let i = 0; i < str.length; i++) view.setUint8(o + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  const blob = new Blob([buf], { type: 'audio/wav' });
  bgAnchor.src = URL.createObjectURL(blob);
  bgAnchor.volume = 0.001;
}

function setIosPlaybackSession() {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== 'playback') {
      navigator.audioSession.type = 'playback';
    }
  } catch (_) {}
}

/**
 * Computes native preservesPitch vs AudioWorklet effectivePitch so speed==pitch runs
 * in zero-artifact native varispeed and unequal settings avoid double-stretching.
 */
function computeRouting(speed, pitch) {
  if (Math.abs(pitch - 1.0) < 1e-4) {
    return { preservesPitch: true, effectivePitch: 1.0, mode: 'Native Speed' };
  }
  if (Math.abs(speed - 1.0) < 1e-4) {
    return { preservesPitch: true, effectivePitch: pitch, mode: 'Worklet Pitch' };
  }
  const ratio = pitch / speed;
  if (Math.abs(ratio - 1.0) < 1e-4) {
    return { preservesPitch: false, effectivePitch: 1.0, mode: 'Native Varispeed' };
  }
  if (ratio >= 0.5 && ratio <= 2.0) {
    return { preservesPitch: false, effectivePitch: ratio, mode: 'Hybrid Worklet' };
  }
  return { preservesPitch: true, effectivePitch: pitch, mode: 'Dual Stretch' };
}

async function ensureWorkletGraph() {
  if (workletReady) {
    if (audioContext && audioContext.state === 'suspended') {
      await audioContext.resume();
    }
    return;
  }

  setIosPlaybackSession();
  ensureBackgroundAnchor();
  bgAnchor.play().catch(() => {});

  const Ctx = window.AudioContext || window.webkitAudioContext;
  audioContext = new Ctx({ latencyHint: 'playback' });
  await audioContext.audioWorklet.addModule('/pitch-processor.js');

  mediaSourceNode = audioContext.createMediaElementSource(audioPlayer);
  pitchNode = new AudioWorkletNode(audioContext, 'pitch-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers'
  });

  mediaSourceNode.connect(pitchNode);
  pitchNode.connect(audioContext.destination);

  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }
  workletReady = true;
}

async function applyAudioSettings() {
  const speed = parseFloat(speedSlider.value);
  const pitch = parseFloat(pitchSlider.value);
  speedVal.textContent = speed.toFixed(2);
  pitchVal.textContent = pitch.toFixed(2);
  localStorage.setItem('ytJamSpeed', String(speed));
  localStorage.setItem('ytJamPitch', String(pitch));
  localStorage.setItem('ytJamLinked', linkToggle.checked ? '1' : '0');

  const { preservesPitch, effectivePitch, mode } = computeRouting(speed, pitch);
  engineBadge.textContent = mode;

  audioPlayer.preservesPitch = preservesPitch;
  audioPlayer.webkitPreservesPitch = preservesPitch;
  audioPlayer.playbackRate = speed;
  audioPlayer.defaultPlaybackRate = speed;

  // Only attach AudioWorklet when independent pitch shifting is actually needed,
  // keeping native <audio> lock-screen varispeed untouched when speed == pitch or pitch == 1.00.
  if (Math.abs(effectivePitch - 1.0) >= 1e-4) {
    try {
      await ensureWorkletGraph();
    } catch (err) {
      statusMsg.textContent = 'AudioWorklet init error: ' + err.message;
    }
  }

  if (pitchNode && pitchNode.port) {
    pitchNode.port.postMessage({ pitchRatio: effectivePitch });
  }

  updateMediaPositionState();
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator) || !track) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title,
    artist: track.channel,
    album: 'YouTube Audio Jam',
    artwork: track.thumbnail ? [{ src: track.thumbnail, sizes: '480x360', type: 'image/jpeg' }] : []
  });

  navigator.mediaSession.setActionHandler('play', () => audioPlayer.play());
  navigator.mediaSession.setActionHandler('pause', () => audioPlayer.pause());
  navigator.mediaSession.setActionHandler('seekbackward', () => {
    audioPlayer.currentTime = Math.max(0, audioPlayer.currentTime - 15);
  });
  navigator.mediaSession.setActionHandler('seekforward', () => {
    audioPlayer.currentTime = Math.min(audioPlayer.duration || Infinity, audioPlayer.currentTime + 15);
  });
  navigator.mediaSession.setActionHandler('seekto', (details) => {
    if (typeof details.seekTime === 'number') {
      audioPlayer.currentTime = details.seekTime;
    }
  });
}

function updateMediaPositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!Number.isFinite(audioPlayer.duration) || audioPlayer.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audioPlayer.duration,
      playbackRate: audioPlayer.playbackRate || 1.0,
      position: Math.min(audioPlayer.duration, Math.max(0, audioPlayer.currentTime || 0))
    });
  } catch (_) {}
}

function extractIdQuick(text) {
  const t = text.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(t)) return t;
  if (/youtube\.com|youtu\.be/i.test(t)) return t;
  return null;
}

async function loadTrack(videoIdOrUrl) {
  statusMsg.textContent = 'Loading audio stream...';
  try {
    const res = await fetch(`/api/info?v=${encodeURIComponent(videoIdOrUrl)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load track');

    currentTrack = data;
    trackTitle.textContent = data.title;
    trackChannel.textContent = data.channel;
    thumbImg.src = data.thumbnail || '/icon.svg';
    resultsCard.style.display = 'none';

    setIosPlaybackSession();
    audioPlayer.src = data.streamUrl;
    audioPlayer.load();
    await applyAudioSettings();
    updateMediaSession(data);

    try {
      await audioPlayer.play();
      statusMsg.textContent = 'Playing';
    } catch (_) {
      statusMsg.textContent = 'Tap Play to start audio';
    }
  } catch (err) {
    statusMsg.textContent = 'Error: ' + err.message;
  }
}

async function searchTracks(query) {
  statusMsg.textContent = 'Searching YouTube...';
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Search failed');

    resultsList.innerHTML = '';
    const items = data.results || [];
    if (items.length === 0) {
      statusMsg.textContent = 'No results found';
      resultsCard.style.display = 'none';
      return;
    }

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'result-item';
      btn.innerHTML = `
        <img src="${item.thumbnail}" alt="">
        <div class="result-meta">
          <div class="result-title"></div>
          <div class="result-sub"></div>
        </div>
      `;
      btn.querySelector('.result-title').textContent = item.title;
      btn.querySelector('.result-sub').textContent = `${item.channel}${item.duration ? ' · ' + formatTime(item.duration) : ''}`;
      btn.addEventListener('click', () => loadTrack(item.id));
      resultsList.appendChild(btn);
    }

    resultsCard.style.display = 'block';
    statusMsg.textContent = `Found ${items.length} results`;
  } catch (err) {
    statusMsg.textContent = 'Search error: ' + err.message;
  }
}

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = queryInput.value.trim();
  if (!q) return;
  const direct = extractIdQuick(q);
  if (direct) {
    loadTrack(direct);
  } else {
    searchTracks(q);
  }
});

playBtn.addEventListener('click', async () => {
  setIosPlaybackSession();
  if (audioContext && audioContext.state === 'suspended') {
    await audioContext.resume();
  }
  if (!audioPlayer.src) {
    statusMsg.textContent = 'Load a YouTube link or search first';
    return;
  }
  if (audioPlayer.paused) {
    await applyAudioSettings();
    audioPlayer.play().catch((err) => {
      statusMsg.textContent = 'Playback blocked: ' + err.message;
    });
  } else {
    audioPlayer.pause();
  }
});

back15Btn.addEventListener('click', () => {
  audioPlayer.currentTime = Math.max(0, audioPlayer.currentTime - 15);
});
fwd15Btn.addEventListener('click', () => {
  audioPlayer.currentTime = Math.min(audioPlayer.duration || Infinity, audioPlayer.currentTime + 15);
});

audioPlayer.addEventListener('play', () => {
  playBtn.textContent = 'Pause';
  statusMsg.textContent = 'Playing';
  if (workletReady && bgAnchor.paused) {
    bgAnchor.play().catch(() => {});
  }
  updateMediaPositionState();
});
audioPlayer.addEventListener('pause', () => {
  playBtn.textContent = 'Play';
  if (!audioPlayer.ended) statusMsg.textContent = 'Paused';
});
audioPlayer.addEventListener('timeupdate', () => {
  if (isSeeking) return;
  const dur = audioPlayer.duration || 0;
  curTimeEl.textContent = formatTime(audioPlayer.currentTime);
  durTimeEl.textContent = formatTime(dur);
  if (dur > 0) {
    seekBar.max = dur;
    seekBar.value = audioPlayer.currentTime;
  }
  updateMediaPositionState();
});

seekBar.addEventListener('input', () => {
  isSeeking = true;
  curTimeEl.textContent = formatTime(parseFloat(seekBar.value));
});
seekBar.addEventListener('change', () => {
  audioPlayer.currentTime = parseFloat(seekBar.value);
  isSeeking = false;
});

speedSlider.addEventListener('input', () => {
  if (linkToggle.checked) {
    pitchSlider.value = speedSlider.value;
  }
  applyAudioSettings();
});
pitchSlider.addEventListener('input', () => {
  if (linkToggle.checked) {
    speedSlider.value = pitchSlider.value;
  }
  applyAudioSettings();
});
linkToggle.addEventListener('change', () => {
  if (linkToggle.checked) {
    pitchSlider.value = speedSlider.value;
  }
  applyAudioSettings();
});

document.querySelectorAll('.btn-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    speedSlider.value = btn.dataset.speed;
    if (linkToggle.checked) {
      pitchSlider.value = btn.dataset.pitch;
    }
    applyAudioSettings();
  });
});

resetBtn.addEventListener('click', () => {
  speedSlider.value = '1.0';
  pitchSlider.value = '1.0';
  applyAudioSettings();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && audioContext && audioContext.state === 'suspended' && !audioPlayer.paused) {
    audioContext.resume().catch(() => {});
  }
});

// Restore saved slider settings
(() => {
  const savedSpd = localStorage.getItem('ytJamSpeed');
  const savedPit = localStorage.getItem('ytJamPitch');
  const savedLink = localStorage.getItem('ytJamLinked');
  if (savedLink !== null) linkToggle.checked = savedLink === '1';
  if (savedSpd) speedSlider.value = savedSpd;
  if (savedPit) pitchSlider.value = savedPit;
  applyAudioSettings();
})();
