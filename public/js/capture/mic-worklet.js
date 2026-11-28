const TARGET_RATE = 16000;
const CHUNK_SAMPLES = TARGET_RATE / 10;
const ENERGY_WINDOW = TARGET_RATE / 100;
const SPEECH_RMS = 0.012;

class MicPcmProcessor extends AudioWorkletProcessor {
  chunk = new DataView(new ArrayBuffer(CHUNK_SAMPLES * 2));
  chunkLength = 0;
  lastActiveSample = null;
  energy = 0;
  resampleWeight = 0;
  resampleSum = 0;

  writeSample(value, endTime) {
    const sample = Math.max(-1, Math.min(1, value));
    this.chunk.setInt16(this.chunkLength * 2, sample * (sample < 0 ? 32768 : 32767), true);
    this.chunkLength += 1;
    this.energy += sample * sample;

    if (this.chunkLength % ENERGY_WINDOW === 0) {
      if (this.energy >= ENERGY_WINDOW * SPEECH_RMS ** 2) this.lastActiveSample = this.chunkLength;
      this.energy = 0;
    }
    if (this.chunkLength !== CHUNK_SAMPLES) return;

    const { buffer } = this.chunk;
    const activeEnd = this.lastActiveSample === null
      ? null
      : endTime - (CHUNK_SAMPLES - this.lastActiveSample) / TARGET_RATE;
    this.port.postMessage({ buffer, activeEnd }, [buffer]);
    this.chunk = new DataView(new ArrayBuffer(CHUNK_SAMPLES * 2));
    this.chunkLength = 0;
    this.lastActiveSample = null;
  }

  process(inputs) {
    const mono = inputs[0][0];
    if (!mono) return true;

    // Weight source samples that straddle an output boundary to keep 44.1 kHz and 48 kHz in sync.
    for (let index = 0; index < mono.length; index += 1) {
      let remaining = TARGET_RATE;
      while (remaining > 0) {
        const weight = Math.min(remaining, sampleRate - this.resampleWeight);
        this.resampleSum += mono[index] * weight;
        this.resampleWeight += weight;
        remaining -= weight;
        if (this.resampleWeight === sampleRate) {
          const endTime = (currentFrame + index + 1 - remaining / TARGET_RATE) / sampleRate;
          this.writeSample(this.resampleSum / sampleRate, endTime);
          this.resampleWeight = 0;
          this.resampleSum = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('mic-pcm', MicPcmProcessor);
