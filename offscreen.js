let audioContext = null;
let mediaStream = null;
let pitchNode = null;
let globalPitchRatio = 1.0;

/**
 * Sets up the Web Audio processing graph with tab audio and AudioWorkletNode.
 * @param {string} streamId - Chrome tabCapture stream ID.
 */
async function setupAudioPipeline(streamId) {
  // Clean up any existing audio pipeline to avoid leaks
  await cleanupAudio();

  // 1. Capture tab audio stream
  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  });

  // 2. Initialize AudioContext tuned for smooth, glitch-free playback
  audioContext = new AudioContext({ latencyHint: 'playback' });

  // 3. Load pitch processor worklet module
  const workletUrl = chrome.runtime.getURL('pitch-processor.js');
  await audioContext.audioWorklet.addModule(workletUrl);

  // 4. Construct stereo graph: Source -> AudioWorkletNode -> Destination
  const source = audioContext.createMediaStreamSource(mediaStream);

  pitchNode = new AudioWorkletNode(audioContext, 'pitch-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers'
  });

  // Apply current pitch ratio immediately
  setPitchRatio(globalPitchRatio);

  source.connect(pitchNode);
  pitchNode.connect(audioContext.destination);

  // Ensure AudioContext stays active while stream is live
  audioContext.onstatechange = () => {
    if (audioContext && mediaStream && audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }
  };

  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }

  console.log(`Audio pipeline active (state: ${audioContext.state}, pitch: ${globalPitchRatio}x)`);
}

/**
 * Updates pitch ratio across Worklet port.
 * @param {number} ratio 
 */
function setPitchRatio(ratio) {
  globalPitchRatio = ratio;
  if (!pitchNode) return;

  if (pitchNode.port) {
    pitchNode.port.postMessage({ pitchRatio: ratio });
  }
}

/**
 * Cleanly stops media tracks, disconnects nodes, and closes AudioContext.
 */
async function cleanupAudio() {
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  if (pitchNode) {
    try {
      pitchNode.disconnect();
    } catch (_) {}
    pitchNode = null;
  }
  if (audioContext) {
    try {
      await audioContext.close();
    } catch (err) {
      console.warn('Error closing AudioContext:', err);
    }
    audioContext = null;
  }
}

// Extension message listener for offscreen audio control
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'INIT_AUDIO') {
    const streamId = message.streamId;
    if (!streamId) {
      sendResponse({ success: false, error: 'Missing streamId' });
      return false;
    }

    setupAudioPipeline(streamId)
      .then(() => {
        sendResponse({ success: true });
      })
      .catch((err) => {
        console.error('setupAudioPipeline failed:', err);
        sendResponse({ success: false, error: err.message });
      });

    return true; // Keep message channel open for async response
  }

  if (message.type === 'SET_PITCH') {
    const ratio = typeof message.pitchRatio === 'number'
      ? message.pitchRatio
      : (typeof message.pitchMultiplier === 'number' ? message.pitchMultiplier : null);

    if (ratio !== null) {
      setPitchRatio(ratio);
      sendResponse({ success: true });
    }
    return false;
  }

  if (message.type === 'STOP_AUDIO') {
    cleanupAudio().then(() => {
      sendResponse({ success: true });
    });
    return true;
  }
});
