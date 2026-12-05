/**
 * Measures "speech started" → "first translated audio arrived" per utterance.
 *
 * An utterance starts when the mic goes above a level threshold after a quiet
 * gap (no speech AND no translated audio for GAP_MS). Its lag is taken once,
 * at the first translated chunk that follows. Utterances that never get a
 * translation (e.g. I spoke the target language, which the model answers with
 * silence) are dropped after ABANDON_MS of silence.
 *
 * This is the lag up to the moment audio reaches the extension. The other
 * person hears it a little later: + ~80 ms playback lead + Meet's own network
 * delay (typically 100-300 ms).
 */
const THRESHOLD = 0.02; // ~ -34 dBFS; speech after AGC is well above this
const GAP_MS = 1200;
const ABANDON_MS = 5000;
const CHUNK_MS = 100;

export class LagMeter {
  private start = 0;
  private answered = false;
  // -Infinity, not 0: performance.now() starts near 0 in a freshly created
  // offscreen document, and 0 would make the first utterance look "not idle".
  private lastVoice = -Infinity;
  private lastOut = -Infinity;

  /** Call for every mic chunk, with the time the chunk arrived. */
  onMic(level: number, now: number) {
    if (level >= THRESHOLD) {
      const idle = now - this.lastVoice > GAP_MS && now - this.lastOut > GAP_MS;
      if (idle) {
        // The voice began somewhere inside this 100 ms chunk; using the
        // chunk's start can overstate lag by up to CHUNK_MS, never understate.
        this.start = now - CHUNK_MS;
        this.answered = false;
      }
      this.lastVoice = now;
    } else if (this.start && !this.answered && now - this.lastVoice > ABANDON_MS) {
      this.start = 0;
    }
  }

  /** Call for every translated chunk; returns the lag once per utterance. */
  onTranslatedAudio(now: number): number | null {
    this.lastOut = now;
    if (this.start && !this.answered) {
      this.answered = true;
      return Math.round(now - this.start);
    }
    return null;
  }
}
