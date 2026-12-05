/**
 * AudioWorklet (runs on the audio thread): float samples → 16-bit PCM, posted
 * to the main thread in chunks (100 ms by default). The AudioContext is created
 * at 16 kHz, so Chrome has already resampled the mic and 100 ms = 1600
 * samples = 3200 bytes, exactly what the model wants.
 */
class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const chunkMs = (options && options.processorOptions && options.processorOptions.chunkMs) || 100;
    this.chunk = new Int16Array(Math.round((sampleRate * chunkMs) / 1000));
    this.len = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        this.chunk[this.len++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.len === this.chunk.length) {
          const out = this.chunk.slice(0);
          // Transfer (not copy) the buffer to the main thread.
          this.port.postMessage(out.buffer, [out.buffer]);
          this.len = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
