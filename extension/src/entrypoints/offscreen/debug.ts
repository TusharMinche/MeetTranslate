/**
 * Debug trace for tests and DevTools (offscreen console → `__mtDebug`): when
 * each translated chunk arrived, how long it plays, and the audio itself. If
 * chunks arrive slower than they play, gaps are the model's pacing, not our
 * playback. `out` = my voice translated, `in` = the others translated.
 */
interface Trace {
  arrivals: { t: number; ms: number; level: number }[];
  pcm: string[];
}
const DEBUG_MAX_CHUNKS = 3000; // a few minutes of audio

export const debug = {
  out: { arrivals: [], pcm: [] } as Trace,
  in: { arrivals: [], pcm: [] } as Trace,
  /** Simulate a dropped connection (outgoing / incoming). */
  dropSession: () => {},
  dropIncoming: () => {},
  /** Incoming: times the others' original voice was turned down / back up. */
  ducks: { down: 0, up: 0 },
  reset() {
    this.out = { arrivals: [], pcm: [] };
    this.in = { arrivals: [], pcm: [] };
    this.ducks = { down: 0, up: 0 };
  },
};
(globalThis as unknown as { __mtDebug: typeof debug }).__mtDebug = debug;

/** Records a 24 kHz PCM16 base64 chunk. */
export function record(trace: Trace, data: string, level: number) {
  if (trace.arrivals.length >= DEBUG_MAX_CHUNKS) return;
  // base64 length * 3/4 = bytes; 2 bytes per sample at 24 kHz.
  trace.arrivals.push({ t: Math.round(performance.now()), ms: (data.length * 0.75) / 2 / 24, level: +level.toFixed(4) });
  trace.pcm.push(data);
}
