let audioContext;
let mediaStream;
let pitchNode;
let globalPitchRatio = 1.0;

function createPitchShifter(ctx) {
  const bufferSize = 4096;
  const processor = ctx.createScriptProcessor(bufferSize, 1, 1);
  processor.pitchRatio = globalPitchRatio; 

  const ringBuffer = new Float32Array(ctx.sampleRate * 4);
  let writeCursor = 0;
  let readCursor1 = 0.0;
  let readCursor2 = 0.0;
  let isBuffered = false;

  processor.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);
    const output = e.outputBuffer.getChannelData(0);
    const bufLen = ringBuffer.length;
    const currentRatio = processor.pitchRatio;

    // 1. Write incoming stream to ring buffer
    for (let i = 0; i < input.length; i++) {
      ringBuffer[writeCursor] = input[i];
      writeCursor = (writeCursor + 1) % bufLen;
    }

    // 2. Buffer cushion check
    if (!isBuffered) {
      if (((writeCursor - Math.floor(readCursor1) + bufLen) % bufLen) > bufferSize * 2) {
        readCursor1 = writeCursor - bufferSize * 1.5;
        if (readCursor1 < 0) readCursor1 += bufLen;
        readCursor2 = (readCursor1 + bufLen / 2) % bufLen;
        isBuffered = true;
      } else {
        output.fill(0);
        return;
      }
    }

    if (currentRatio === 1.0) {
      for (let i = 0; i < output.length; i++) {
        output[i] = input[i] || 0;
      }
      return;
    }

    // 3. Smooth crossfading dual-pointer resampling (eliminates stutters/clicks)
    const crossfadeWindow = bufferSize / 2;
    for (let i = 0; i < output.length; i++) {
      const int1 = Math.floor(readCursor1);
      const frac1 = readCursor1 - int1;
      const s1 = ringBuffer[int1 % bufLen] * (1 - frac1) + ringBuffer[(int1 + 1) % bufLen] * frac1;

      const int2 = Math.floor(readCursor2);
      const frac2 = readCursor2 - int2;
      const s2 = ringBuffer[int2 % bufLen] * (1 - frac2) + ringBuffer[(int2 + 1) % bufLen] * frac2;

      // Calculate crossfade weight based on distance from write cursor
      const distance1 = (writeCursor - int1 + bufLen) % bufLen;
      let weight1 = 1.0;
      if (distance1 < crossfadeWindow) {
        weight1 = distance1 / crossfadeWindow;
      } else if (distance1 > bufLen - crossfadeWindow) {
        weight1 = (bufLen - distance1) / crossfadeWindow;
      }

      output[i] = s1 * weight1 + s2 * (1 - weight1);

      // Advance read cursors
      readCursor1 = (readCursor1 + currentRatio) % bufLen;
      readCursor2 = (readCursor2 + currentRatio) % bufLen;
    }
  };

  return processor;
}

chrome.runtime.onMessage.addListener(async (message) => {
  if (message.type === 'INIT_AUDIO') {
    const streamId = message.streamId;

    try {
      if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
      }
      if (audioContext) {
        await audioContext.close();
      }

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
      pitchNode.pitchRatio = globalPitchRatio;

      source.connect(pitchNode);
      pitchNode.connect(audioContext.destination);
    } catch (err) {
      console.error('Failed to capture audio stream:', err);
    }
  }

  if (message.type === 'SET_PITCH') {
    globalPitchRatio = message.pitchMultiplier;
    if (pitchNode) {
      pitchNode.pitchRatio = message.pitchMultiplier;
    }
  }
});