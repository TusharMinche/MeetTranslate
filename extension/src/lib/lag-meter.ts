/**
 * Per-utterance timing, measured where the audio enters and leaves the model:
 *
 *   start lag: speech started            → first translated audio arrived
 *   tail:      speech ended (last voice)  → last translated audio arrived
 *
 * The start lag is how long the listener waits before hearing anything. The
 * tail is the wait after I stop talking, which is what usually *feels* like
 * "the delay" in a conversation.
 *
 * An utterance starts when the mic goes above a level threshold after a quiet
 * gap (no speech AND no translated audio for GAP_MS). Utterances that never
 * get a translation (e.g. I spoke the target language, which the model answers
 * with silence) are dropped after ABANDON_MS of silence.
 *
 * The listener hears everything a bit later still: + the playback buffer
 * (reported by the page) + Meet's network delay (typically 100-300 ms).
 */
const THRESHOLD = 0.02; // ~ -34 dBFS; speech after AGC is well above this
const GAP_MS = 1200;
const OUTPUT_DONE_MS = 800; // no translated audio for this long = translation finished
const ABANDON_MS = 5000;

export type LagEvent = { kind: 'start' | 'tail'; ms: number };

export class LagMeter {
  private start = 0;
  private answered = false;
  // -Infinity, not 0: performance.now() starts near 0 in a freshly created
  // offscreen document, and 0 would make the first utterance look "not idle".
  private lastVoice = -Infinity;
  private lastOut = -Infinity;

  constructor(private chunkMs: number) {}

  /** Call for every mic chunk, with the time the chunk arrived. */
  onMic(level: number, now: number): LagEvent | null {
    if (level >= THRESHOLD) {
      const idle = now - this.lastVoice > GAP_MS && now - this.lastOut > GAP_MS;
      if (idle) {
        // The voice began somewhere inside this chunk; using the chunk's
        // start can overstate lag by up to one chunk, never understate.
        this.start = now - this.chunkMs;
        this.answered = false;
      }
      this.lastVoice = now;
      return null;
    }
    if (!this.start) return null;
    if (this.answered && now - this.lastVoice > GAP_MS && now - this.lastOut > OUTPUT_DONE_MS) {
      this.start = 0;
      return { kind: 'tail', ms: Math.round(this.lastOut - this.lastVoice) };
    }
    if (!this.answered && now - this.lastVoice > ABANDON_MS) this.start = 0;
    return null;
  }

  /** Call for every translated chunk; returns the start lag once per utterance. */
  onTranslatedAudio(now: number): LagEvent | null {
    this.lastOut = now;
    if (this.start && !this.answered) {
      this.answered = true;
      return { kind: 'start', ms: Math.round(now - this.start) };
    }
    return null;
  }
}
