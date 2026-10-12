let audioContext;
let mediaStream;
let pitchNode;

function createPitchShifter(ctx) {
  const bufferSize = 2048;
  const grainSize = bufferSize / 2;
  const delayBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
  const delayData = delayBuffer.getChannelData(0);

  const processor = ctx.createScriptProcessor(bufferSize, 1, 1);
  let pitchRatio = 1.0; 
  let phase = 0;

  processor.setPitch = (multiplier) => {
    pitchRatio = multiplier;
  };

  processor.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);
    const output = e.outputBuffer.getChannelData(0);

    for (let i = 0; i < input.length; i++) {
      if (pitchRatio === 1.0) {
        output[i] = input[i];
        continue;
      }

      // Write incoming audio to ring buffer
      delayData[phase % bufferSize] = input[i];

      // Linear speed up / pitch up: read pointer advances proportionally with pitchRatio
      let readPos = (phase + (phase % grainSize) * (pitchRatio - 1)) % bufferSize;
      if (readPos < 0) readPos += bufferSize;

      const idx = Math.floor(readPos);
      const frac = readPos - idx;
      const sample1 = delayData[idx % bufferSize];
      const sample2 = delayData[(idx + 1) % bufferSize];

      output[i] = sample1 + frac * (sample2 - sample1);
      phase++;
    }
  };

  return processor;
}

chrome.runtime.onMessage.addListener(async (message) => {
  if (message.type === 'INIT_AUDIO') {
    const streamId = message.streamId;

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId
          }
        },
        video: false
      });

      audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(mediaStream);

      pitchNode = createPitchShifter(audioContext);

      source.connect(pitchNode);
      pitchNode.connect(audioContext.destination);
    } catch (err) {
      console.error('Failed to capture audio stream:', err);
    }
  }

  if (message.type === 'SET_PITCH' && pitchNode) {
    pitchNode.setPitch(message.pitchMultiplier);
  }
});