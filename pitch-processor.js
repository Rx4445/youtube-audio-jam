/**
 * High-Resolution Stereo Phase Vocoder Pitch Shifter (AudioWorkletProcessor)
 *
 * Architecture:
 * - Packed Stereo Real-FFT (N = 4096, 11.7 Hz bin spacing @ 48 kHz) computing L & R in 1 complex FFT/IFFT.
 * - Hann analysis & synthesis windows at 93.75% synthesis overlap (Hs = 256, exact COLA sum = 6.0).
 * - Independent stereo peak-picking with Identity Phase Locking (Laroche & Dolson)
 *   to preserve harmonic coherence, transients, and stereo panning without cross-channel corruption.
 * - Selective per-peak transient phase reset (vibrato-safe via 3-bin neighborhood check) to keep
 *   drums, plucks, and speech consonants crisp without metallic smearing.
 * - Smooth raised-cosine frequency-domain anti-aliasing when pitching up (ratio > 1.0).
 * - 16-tap Blackman-Harris windowed-sinc polyphase resampler (256 phases + linear LUT interpolation)
 *   + smooth 1.00x dry bypass.
 */
class PitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.fftSize = 4096;
    this.halfSize = 2048;
    this.hopSynth = 256; // N / 16 -> exact COLA for Hann^2 with sum = 6.0
    this.colaNorm = 1.0 / 6.0;

    // Input circular buffer (must hold >= maxWarmup * maxHa + fftSize = 8 * 1024 + 4096 = 12288 @ 0.5x)
    this.inBufSize = 16384;
    this.inMask = this.inBufSize - 1;
    this.inBufL = new Float32Array(this.inBufSize);
    this.inBufR = new Float32Array(this.inBufSize);
    this.inTotalWritten = 0;
    this.prevAnalysisSample = 0;

    // Stretched output circular buffer
    this.stretchBufSize = 16384;
    this.stretchMask = this.stretchBufSize - 1;
    this.stretchBufL = new Float32Array(this.stretchBufSize);
    this.stretchBufR = new Float32Array(this.stretchBufSize);
    this.stretchReadyEnd = 0;
    this.stretchReadPos = 0.0;

    // Precomputed Hann window and FFT twiddle / bit-reversal tables (zero allocation in process)
    this.window = new Float32Array(this.fftSize);
    for (let n = 0; n < this.fftSize; n++) {
      this.window[n] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * n) / this.fftSize));
    }

    const N = this.fftSize;
    this.bitRev = new Uint16Array(N);
    const bits = 12; // log2(4096)
    for (let i = 0; i < N; i++) {
      let rev = 0;
      let x = i;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = rev;
    }

    this.cosTable = new Float32Array(N / 2);
    this.sinTable = new Float32Array(N / 2);
    for (let i = 0; i < N / 2; i++) {
      const angle = (-2.0 * Math.PI * i) / N;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    // Precomputed 16-tap Blackman-Harris windowed-sinc polyphase LUT (256 phases + guard row)
    this.sincTaps = 16;
    this.sincHalf = 8;
    this.sincPhases = 256;
    this.sincLut = new Float32Array((this.sincPhases + 1) * this.sincTaps);
    const a0 = 0.35875;
    const a1 = 0.48829;
    const a2 = 0.14128;
    const a3 = 0.01168;
    for (let p = 0; p <= this.sincPhases; p++) {
      const frac = p / this.sincPhases;
      let sum = 0.0;
      const base = p * this.sincTaps;
      for (let t = 0; t < this.sincTaps; t++) {
        const x = (t - (this.sincHalf - 1)) - frac;
        const s = Math.abs(x) < 1e-9 ? 1.0 : Math.sin(Math.PI * x) / (Math.PI * x);
        const u = (x + this.sincHalf) / this.sincTaps;
        let w = 0.0;
        if (u >= 0.0 && u <= 1.0) {
          w = a0
            - a1 * Math.cos(2.0 * Math.PI * u)
            + a2 * Math.cos(4.0 * Math.PI * u)
            - a3 * Math.cos(6.0 * Math.PI * u);
        }
        const val = s * w;
        this.sincLut[base + t] = val;
        sum += val;
      }
      const invSum = 1.0 / sum;
      for (let t = 0; t < this.sincTaps; t++) {
        this.sincLut[base + t] *= invSum;
      }
    }

    // FFT scratch buffers
    this.fftRe = new Float32Array(N);
    this.fftIm = new Float32Array(N);

    // Phase vocoder per-bin state (bins 0..N/2)
    const bins = this.halfSize + 1;
    this.magL = new Float32Array(bins);
    this.magR = new Float32Array(bins);
    this.prevMagL = new Float32Array(bins);
    this.prevMagR = new Float32Array(bins);
    this.phaseL = new Float32Array(bins);
    this.phaseR = new Float32Array(bins);
    this.prevAnaPhaseL = new Float32Array(bins);
    this.prevAnaPhaseR = new Float32Array(bins);
    this.rotL = new Float32Array(bins);
    this.rotR = new Float32Array(bins);
    this.outPhaseL = new Float32Array(bins);
    this.outPhaseR = new Float32Array(bins);
    this.peakBinL = new Uint16Array(bins);
    this.peakBinR = new Uint16Array(bins);
    this.hasPrevFrame = false;

    // Pitch ratio & bypass state
    this.targetRatio = 1.0;
    this.currentRatio = 1.0;
    this.bypassMix = 1.0;
    this.pvPrimed = false;

    this.port.onmessage = (e) => {
      if (e.data) {
        const val = typeof e.data.pitchRatio === 'number'
          ? e.data.pitchRatio
          : (typeof e.data.pitchMultiplier === 'number' ? e.data.pitchMultiplier : null);
        if (val !== null && Number.isFinite(val)) {
          this.targetRatio = Math.max(0.5, Math.min(2.0, val));
        }
      }
    };
  }

  /**
   * In-place radix-2 Cooley-Tukey FFT (inverse = false) or normalized IFFT (inverse = true).
   */
  runFFT(re, im, inverse) {
    const N = this.fftSize;
    const bitRev = this.bitRev;
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;

    for (let i = 0; i < N; i++) {
      const j = bitRev[i];
      if (i < j) {
        let tmp = re[i];
        re[i] = re[j];
        re[j] = tmp;
        tmp = im[i];
        im[i] = im[j];
        im[j] = tmp;
      }
    }

    const sign = inverse ? -1.0 : 1.0;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        let tableIdx = 0;
        for (let j = 0; j < half; j++) {
          const wr = cosTable[tableIdx];
          const wi = sinTable[tableIdx] * sign;
          const idx1 = i + j;
          const idx2 = idx1 + half;

          const tr = wr * re[idx2] - wi * im[idx2];
          const ti = wr * im[idx2] + wi * re[idx2];

          re[idx2] = re[idx1] - tr;
          im[idx2] = im[idx1] - ti;
          re[idx1] += tr;
          im[idx1] += ti;

          tableIdx += step;
        }
      }
    }

    if (inverse) {
      const invN = 1.0 / N;
      for (let i = 0; i < N; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }

  /**
   * Wraps phase difference into [-PI, PI].
   */
  wrapPhase(x) {
    const twoPi = 2.0 * Math.PI;
    return x - twoPi * Math.floor((x + Math.PI) / twoPi);
  }

  /**
   * Identifies strict local spectral peaks across bins 1..halfN-1 and assigns midpoint regions.
   */
  pickPeaks(mag, peakBin) {
    const halfN = this.halfSize;
    let lastPeak = -1;
    for (let k = 1; k < halfN; k++) {
      if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) {
        if (lastPeak < 0) {
          for (let j = 1; j <= k; j++) {
            peakBin[j] = k;
          }
        } else {
          const mid = (lastPeak + k) >> 1;
          for (let j = mid + 1; j <= k; j++) {
            peakBin[j] = k;
          }
        }
        peakBin[k] = k;
        lastPeak = k;
      } else if (lastPeak >= 0) {
        peakBin[k] = lastPeak;
      }
    }
    if (lastPeak < 0) {
      for (let k = 1; k < halfN; k++) {
        peakBin[k] = k;
      }
    } else {
      peakBin[halfN] = lastPeak;
    }
  }

  /**
   * Resets vocoder phase state and primes overlap-add buffer from recent input history.
   */
  primeVocoder(ratio) {
    this.stretchBufL.fill(0.0);
    this.stretchBufR.fill(0.0);
    this.prevMagL.fill(0.0);
    this.prevMagR.fill(0.0);
    this.prevAnaPhaseL.fill(0.0);
    this.prevAnaPhaseR.fill(0.0);
    this.rotL.fill(0.0);
    this.rotR.fill(0.0);
    this.hasPrevFrame = false;

    const numWarmup = this.fftSize / this.hopSynth; // 8 frames
    const approxHopAna = this.hopSynth / ratio;
    const startSample = (this.inTotalWritten - 1) - Math.round((numWarmup - 1) * approxHopAna);

    this.stretchReadyEnd = 0;
    this.stretchReadPos = 0.0;
    this.prevAnalysisSample = startSample;

    for (let f = 0; f < numWarmup; f++) {
      const analysisEndSample = Math.round(startSample + f * approxHopAna);
      this.synthesizeFrame(analysisEndSample, ratio);
    }

    // Place read cursor inside the newly completed region with enough margin for sinc lookback
    this.stretchReadPos = Math.max(this.sincHalf + 2.0, this.stretchReadyEnd - this.hopSynth);
    this.pvPrimed = true;
  }

  /**
   * Processes one analysis frame ending at analysisEndSample and overlap-adds hopSynth
   * time-stretched samples into stretchBuf.
   */
  synthesizeFrame(analysisEndSample, ratio) {
    const N = this.fftSize;
    const halfN = this.halfSize;
    const Hs = this.hopSynth;
    const inMask = this.inMask;
    const inBufL = this.inBufL;
    const inBufR = this.inBufR;
    const win = this.window;
    const re = this.fftRe;
    const im = this.fftIm;

    // 1. Load windowed stereo frame: re = L, im = R
    const frameStart = analysisEndSample - N + 1;
    for (let n = 0; n < N; n++) {
      const idx = (frameStart + n) & inMask;
      const w = win[n];
      re[n] = inBufL[idx] * w;
      im[n] = inBufR[idx] * w;
    }

    // 2. Forward packed stereo FFT
    this.runFFT(re, im, false);

    // 3. Unpack L and R spectra & compute magnitudes + phases
    const magL = this.magL;
    const magR = this.magR;
    const phaseL = this.phaseL;
    const phaseR = this.phaseR;

    // DC (k = 0) and Nyquist (k = N/2)
    magL[0] = Math.abs(re[0]);
    magR[0] = Math.abs(im[0]);
    phaseL[0] = re[0] >= 0.0 ? 0.0 : Math.PI;
    phaseR[0] = im[0] >= 0.0 ? 0.0 : Math.PI;

    magL[halfN] = Math.abs(re[halfN]);
    magR[halfN] = Math.abs(im[halfN]);
    phaseL[halfN] = re[halfN] >= 0.0 ? 0.0 : Math.PI;
    phaseR[halfN] = im[halfN] >= 0.0 ? 0.0 : Math.PI;

    for (let k = 1; k < halfN; k++) {
      const rk = re[k];
      const ik = im[k];
      const rn = re[N - k];
      const inNeg = im[N - k];

      const lRe = 0.5 * (rk + rn);
      const lIm = 0.5 * (ik - inNeg);
      const rRe = 0.5 * (ik + inNeg);
      const rIm = 0.5 * (rn - rk);

      magL[k] = Math.hypot(lRe, lIm);
      magR[k] = Math.hypot(rRe, rIm);
      phaseL[k] = Math.atan2(lIm, lRe);
      phaseR[k] = Math.atan2(rIm, rRe);
    }

    // 4. Phase Vocoder propagation with Coherence-Adaptive Stereo Phase Rotation & Transient Reset
    const prevMagL = this.prevMagL;
    const prevMagR = this.prevMagR;
    const prevAnaPhaseL = this.prevAnaPhaseL;
    const prevAnaPhaseR = this.prevAnaPhaseR;
    const rotL = this.rotL;
    const rotR = this.rotR;
    const outPhaseL = this.outPhaseL;
    const outPhaseR = this.outPhaseR;
    const peakBinL = this.peakBinL;
    const peakBinR = this.peakBinR;

    const Ha = Math.max(1, analysisEndSample - this.prevAnalysisSample);
    this.prevAnalysisSample = analysisEndSample;

    if (!this.hasPrevFrame) {
      for (let k = 0; k <= halfN; k++) {
        prevAnaPhaseL[k] = phaseL[k];
        prevAnaPhaseR[k] = phaseR[k];
        rotL[k] = 0.0;
        rotR[k] = 0.0;
        outPhaseL[k] = phaseL[k];
        outPhaseR[k] = phaseR[k];
      }
      this.hasPrevFrame = true;
    } else {
      const twoPi = 2.0 * Math.PI;
      const anaFreqPerBin = twoPi / N;
      const expectedStep = anaFreqPerBin * Ha;
      const ratioH = Hs / Ha;

      this.pickPeaks(magL, peakBinL);
      this.pickPeaks(magR, peakBinR);

      let avgMagL = 0.0;
      let avgMagR = 0.0;
      for (let k = 1; k < halfN; k++) {
        avgMagL += magL[k];
        avgMagR += magR[k];
      }
      const transientFloorL = (avgMagL / halfN) * 0.25;
      const transientFloorR = (avgMagR / halfN) * 0.25;

      // Advance phase rotation for every spectral peak bin (resetting on sharp local attack transients)
      for (let k = 1; k < halfN; k++) {
        const isPeakL = peakBinL[k] === k;
        const isPeakR = peakBinR[k] === k;
        if (!isPeakL && !isPeakR) continue;

        const baseRot = (Hs - Ha) * (k * anaFreqPerBin);
        const binBase = k * expectedStep;
        let resetL = false;
        let resetR = false;

        if (isPeakL) {
          const prevLocalL = Math.max(prevMagL[k - 1], prevMagL[k], prevMagL[k + 1]);
          if (magL[k] > transientFloorL && magL[k] > prevLocalL * 2.5) resetL = true;
        }
        if (isPeakR) {
          const prevLocalR = Math.max(prevMagR[k - 1], prevMagR[k], prevMagR[k + 1]);
          if (magR[k] > transientFloorR && magR[k] > prevLocalR * 2.5) resetR = true;
        }

        if (isPeakL) {
          if (resetL && (resetR || magL[k] > 3.0 * magR[k])) {
            rotL[k] = 0.0;
          } else {
            const dL = this.wrapPhase(phaseL[k] - prevAnaPhaseL[k] - binBase);
            rotL[k] = this.wrapPhase(rotL[k] + baseRot + (ratioH - 1.0) * dL);
          }
        }
        if (isPeakR) {
          if (resetR && (resetL || magR[k] > 3.0 * magL[k])) {
            rotR[k] = 0.0;
          } else {
            const dR = this.wrapPhase(phaseR[k] - prevAnaPhaseR[k] - binBase);
            rotR[k] = this.wrapPhase(rotR[k] + baseRot + (ratioH - 1.0) * dR);
          }
        }

        // Preserve inter-channel stereo phase difference when both channels share the peak (within 3:1)
        if (isPeakL && isPeakR && magL[k] <= 3.0 * magR[k] && magR[k] <= 3.0 * magL[k]) {
          const wL = magL[k] * magL[k];
          const wR = magR[k] * magR[k];
          const wRFrac = wR / (wL + wR + 1e-18);
          const shared = this.wrapPhase(rotL[k] + wRFrac * this.wrapPhase(rotR[k] - rotL[k]));
          rotL[k] = shared;
          rotR[k] = shared;
        }
      }

      // Lock non-peak bins to their channel's parent peak rotation, keeping coherent stereo coupled
      for (let k = 1; k < halfN; k++) {
        const pL = peakBinL[k];
        if (pL !== k) rotL[k] = rotL[pL];
        const pR = peakBinR[k];
        if (pR !== k) rotR[k] = rotR[pR];

        if (magL[k] <= 3.0 * magR[k] && magR[k] <= 3.0 * magL[k] && Math.abs(pL - pR) <= 2) {
          const wL = magL[k] * magL[k];
          const wR = magR[k] * magR[k];
          const wRFrac = wR / (wL + wR + 1e-18);
          const shared = this.wrapPhase(rotL[k] + wRFrac * this.wrapPhase(rotR[k] - rotL[k]));
          rotL[k] = shared;
          rotR[k] = shared;
        }

        outPhaseL[k] = phaseL[k] + rotL[k];
        outPhaseR[k] = phaseR[k] + rotR[k];
        prevAnaPhaseL[k] = phaseL[k];
        prevAnaPhaseR[k] = phaseR[k];
      }

      // Preserve DC and Nyquist signs directly
      outPhaseL[0] = phaseL[0];
      outPhaseR[0] = phaseR[0];
      outPhaseL[halfN] = phaseL[halfN];
      outPhaseR[halfN] = phaseR[halfN];
    }

    prevMagL.set(magL);
    prevMagR.set(magR);

    // 5. Reconstruct complex spectra + smooth raised-cosine anti-aliasing when ratio > 1.0
    const maxBin = ratio > 1.0
      ? Math.min(halfN, Math.floor((halfN / ratio) - 2))
      : halfN;

    re[0] = magL[0] * Math.cos(outPhaseL[0]);
    im[0] = magR[0] * Math.cos(outPhaseR[0]);

    if (maxBin >= halfN) {
      re[halfN] = magL[halfN] * Math.cos(outPhaseL[halfN]);
      im[halfN] = magR[halfN] * Math.cos(outPhaseR[halfN]);
    } else {
      re[halfN] = 0.0;
      im[halfN] = 0.0;
    }

    const taperBins = 12;
    for (let k = 1; k < halfN; k++) {
      if (k > maxBin) {
        re[k] = 0.0;
        im[k] = 0.0;
        re[N - k] = 0.0;
        im[N - k] = 0.0;
        continue;
      }

      let aaGain = 1.0;
      if (ratio > 1.0 && k > maxBin - taperBins) {
        const t = (maxBin - k) / taperBins;
        aaGain = 0.5 * (1.0 - Math.cos(Math.PI * t));
      }

      const mL = magL[k] * aaGain;
      const mR = magR[k] * aaGain;
      const pL = outPhaseL[k];
      const pR = outPhaseR[k];

      const lRe = mL * Math.cos(pL);
      const lIm = mL * Math.sin(pL);
      const rRe = mR * Math.cos(pR);
      const rIm = mR * Math.sin(pR);

      // Pack Z = X_L + j * X_R using Hermitian symmetry for real outputs
      re[k] = lRe - rIm;
      im[k] = lIm + rRe;
      re[N - k] = lRe + rIm;
      im[N - k] = rRe - lIm;
    }

    // 6. Inverse packed stereo FFT -> re = time L, im = time R
    this.runFFT(re, im, true);

    // 7. Windowed overlap-add into stretchBuf
    const frameOutStart = this.stretchReadyEnd;
    const stretchMask = this.stretchMask;
    const stretchBufL = this.stretchBufL;
    const stretchBufR = this.stretchBufR;
    const colaNorm = this.colaNorm;

    const alreadyAccumulated = N - Hs;
    for (let n = 0; n < alreadyAccumulated; n++) {
      const idx = (frameOutStart + n) & stretchMask;
      const w = win[n] * colaNorm;
      stretchBufL[idx] += re[n] * w;
      stretchBufR[idx] += im[n] * w;
    }
    for (let n = alreadyAccumulated; n < N; n++) {
      const idx = (frameOutStart + n) & stretchMask;
      const w = win[n] * colaNorm;
      stretchBufL[idx] = re[n] * w;
      stretchBufR[idx] = im[n] * w;
    }

    this.stretchReadyEnd = frameOutStart + Hs;
  }

  /**
   * 16-tap Blackman-Harris windowed-sinc polyphase resampler with linear LUT interpolation.
   */
  readSincStretch(buf, pos) {
    const mask = this.stretchMask;
    const taps = this.sincTaps;
    const half = this.sincHalf;
    const lut = this.sincLut;

    const intPos = Math.floor(pos);
    const frac = pos - intPos;
    const pFloat = frac * this.sincPhases;
    const pIdx = Math.floor(pFloat);
    const pAlpha = pFloat - pIdx;
    const base0 = pIdx * taps;
    const base1 = base0 + taps;

    let acc = 0.0;
    const startIdx = intPos - (half - 1);
    for (let t = 0; t < taps; t++) {
      const c0 = lut[base0 + t];
      const c = c0 + pAlpha * (lut[base1 + t] - c0);
      acc += buf[(startIdx + t) & mask] * c;
    }
    return acc;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];

    if (!input || input.length === 0 || !output || output.length === 0) {
      return true;
    }

    const inputL = input[0];
    const inputR = input.length > 1 ? input[1] : input[0];
    const outputL = output[0];
    const hasRightOutput = output.length > 1;
    const outputR = hasRightOutput ? output[1] : null;

    const numSamples = inputL.length;
    const inMask = this.inMask;
    const inBufL = this.inBufL;
    const inBufR = this.inBufR;
    const bypassStep = 1.0 / 512.0;
    const readMargin = this.sincHalf + 2.0;

    let currentRatio = this.currentRatio;
    const targetRatio = this.targetRatio;

    for (let i = 0; i < numSamples; i++) {
      currentRatio += (targetRatio - currentRatio) * 0.002;

      const dryL = inputL[i];
      const dryR = inputR[i];

      const wIdx = this.inTotalWritten & inMask;
      inBufL[wIdx] = dryL;
      inBufR[wIdx] = dryR;
      this.inTotalWritten++;

      const isUnity = Math.abs(targetRatio - 1.0) < 1e-4 && Math.abs(currentRatio - 1.0) < 5e-4;
      if (isUnity) {
        this.bypassMix = Math.min(1.0, this.bypassMix + bypassStep);
      } else {
        this.bypassMix = Math.max(0.0, this.bypassMix - bypassStep);
      }

      if (this.bypassMix >= 1.0) {
        outputL[i] = dryL;
        if (hasRightOutput) {
          outputR[i] = dryR;
        }
        this.pvPrimed = false;
        continue;
      }

      if (!this.pvPrimed) {
        this.primeVocoder(currentRatio);
      }

      // Ensure stretchBuf has enough completed samples ahead of stretchReadPos for 16-tap sinc
      while (this.stretchReadPos + readMargin >= this.stretchReadyEnd) {
        this.synthesizeFrame(this.inTotalWritten - 1, currentRatio);
      }

      const wetL = this.readSincStretch(this.stretchBufL, this.stretchReadPos);
      const wetR = hasRightOutput ? this.readSincStretch(this.stretchBufR, this.stretchReadPos) : 0.0;
      this.stretchReadPos += currentRatio;

      const mix = this.bypassMix;
      outputL[i] = wetL * (1.0 - mix) + dryL * mix;
      if (hasRightOutput) {
        outputR[i] = wetR * (1.0 - mix) + dryR * mix;
      }
    }

    this.currentRatio = currentRatio;
    return true;
  }
}

registerProcessor('pitch-processor', PitchProcessor);
