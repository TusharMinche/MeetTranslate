/**
 * Pairs what I said with its translation, one "turn" per sentence.
 *
 * Turns come from my speech only: a pause of at least GAP_MS in the mic starts
 * a new turn. The translation runs seconds behind, so I often start the next
 * sentence while the previous one is still being played. Translated audio is
 * therefore matched in order, like an interpreter working through a queue:
 *
 *   - the model's output comes in bursts separated by short silences;
 *   - each new burst belongs to the OLDEST turn that has no translation yet
 *     (or continues the previous burst's turn if every turn has one);
 *   - every audible chunk carries its turn id to the Meet tab, which reports
 *     back exactly when it played, so play times land on the right turn.
 *
 * A turn is closed (and logged) once its translation is over: a later turn's
 * translation has started, or everything has been quiet for a while. A turn
 * that never gets a translation (I spoke the target language, so the model
 * stayed silent) is closed after ABANDON_MS.
 *
 * Limits: the model sometimes pauses mid-sentence; if a newer turn is waiting,
 * the rest of that sentence is credited to the newer turn. And a skipped
 * same-language turn can be credited with the next sentence's translation if
 * it comes within ABANDON_MS.
 *
 * All times are wall-clock ms (Date.now()), so they can be compared with times
 * measured in the Meet tab and printed as clock times in the log.
 */
const MIC_THRESHOLD = 0.02; // ~ -34 dBFS; speech after AGC is well above this
export const OUTPUT_THRESHOLD = 0.01; // the model streams silence between phrases
const GAP_MS = 1200; // pause in my speech that starts a new turn
// The model pauses ~1 s inside a sentence when the source puts the key word
// last (Marathi/Hindi verbs come at the end, so it says "You can…", waits,
// then finishes). Measured gaps: ~1.0 s inside a sentence, 4 s+ between.
const BURST_GAP_MS = 1500; // pause in the translation that starts a new burst
const OUT_QUIET_MS = 2000; // translation over if quiet this long
const ABANDON_MS = 5000; // no translation this long after I stopped → none coming
const SAID_WHILE_SPEAKING_MS = 400; // text this close to audible audio belongs to it

export interface Turn {
  speechStart: number;
  speechEnd: number;
  /** Transcription of what I said (input language, auto-detected). */
  heard: string;
  /** Transcription of the translation. */
  said: string;
  /** First audible translated audio received from the model. */
  firstArrival: number | null;
  /** When audible translation started / stopped playing into Meet's mic. */
  playStart: number | null;
  playEnd: number | null;
}

interface OpenTurn extends Turn {
  id: number;
  /** Last time audible translation for this turn arrived. */
  lastOut: number;
}

export class TurnTracker {
  private open: OpenTurn[] = [];
  private nextId = 1;
  private lastVoice = -Infinity;
  private lastOut = -Infinity;
  /** Turn that the current burst of translation belongs to. */
  private owner: OpenTurn | null = null;
  /**
   * Translation text that arrived while the translation was silent. The
   * model sends words slightly BEFORE their audio, so text received in a pause
   * belongs to whichever turn the next audible chunk goes to.
   */
  private pendingSaid = '';

  constructor(private chunkMs: number) {}

  /** Every mic chunk. Returns the turns that closed. */
  onMic(level: number, now: number): Turn[] {
    if (level >= MIC_THRESHOLD) {
      const latest = this.open.at(-1);
      if (!latest || now - this.lastVoice > GAP_MS) {
        this.open.push({
          id: this.nextId++,
          // The voice began somewhere inside this chunk; the chunk's start can
          // overstate lag by up to one chunk, never understate it.
          speechStart: now - this.chunkMs,
          speechEnd: now,
          heard: '',
          said: '',
          firstArrival: null,
          playStart: null,
          playEnd: null,
          lastOut: -Infinity,
        });
      } else {
        latest.speechEnd = now;
      }
      this.lastVoice = now;
    }
    return this.collect(now);
  }

  /** Every translated chunk from the model. Returns the owning turn id, or null if silent. */
  onOutput(level: number, now: number): number | null {
    if (level < OUTPUT_THRESHOLD) return null;
    const newBurst = now - this.lastOut > BURST_GAP_MS || !this.owner || !this.open.includes(this.owner);
    if (newBurst) {
      const waiting = this.open.find((t) => t.firstArrival === null && t.speechStart <= now);
      if (waiting) this.owner = waiting;
      else if (!this.owner || !this.open.includes(this.owner)) this.owner = this.open.at(-1) ?? null;
    }
    this.lastOut = now;
    const t = this.owner;
    if (!t) return null;
    t.firstArrival ??= now;
    t.lastOut = now;
    t.said += this.pendingSaid;
    this.pendingSaid = '';
    return t.id;
  }

  /** The Meet tab reports when a turn's audible translation played. */
  onPlayed(id: number, start: number, end: number) {
    const t = this.open.find((x) => x.id === id);
    if (!t) return;
    t.playStart = Math.min(t.playStart ?? Infinity, start);
    t.playEnd = Math.max(t.playEnd ?? 0, end);
  }

  /** Transcript of my speech: belongs to the sentence I'm saying now. */
  onHeard(text: string) {
    const t = this.open.at(-1);
    if (t) t.heard += text;
  }

  /** Transcript of the translation: belongs to the turn whose audio is playing. */
  onSaid(text: string, now: number) {
    const speaking = now - this.lastOut < SAID_WHILE_SPEAKING_MS;
    if (speaking && this.owner && this.open.includes(this.owner)) this.owner.said += text;
    else this.pendingSaid += text;
  }

  /** Close everything (on Stop). */
  closeAll(): Turn[] {
    const all = this.open;
    this.open = [];
    this.owner = null;
    const last = all.at(-1);
    if (last && this.pendingSaid) last.said += this.pendingSaid;
    this.pendingSaid = '';
    return all.map(finish);
  }

  private collect(now: number): Turn[] {
    const done: Turn[] = [];
    const quiet = now - this.lastVoice > GAP_MS && now - this.lastOut > OUT_QUIET_MS;
    this.open = this.open.filter((t) => {
      const answered = t.firstArrival !== null;
      const translationMovedOn = answered && this.owner !== t && now - t.lastOut > OUT_QUIET_MS;
      const allQuiet = answered && quiet;
      const abandoned = !answered && now - t.speechEnd > ABANDON_MS;
      if (translationMovedOn || allQuiet || abandoned) {
        done.push(finish(t));
        if (this.owner === t) this.owner = null;
        return false;
      }
      return true;
    });
    return done;
  }
}

function finish(t: OpenTurn): Turn {
  return {
    speechStart: t.speechStart,
    speechEnd: t.speechEnd,
    heard: clean(t.heard),
    said: clean(t.said),
    firstArrival: t.firstArrival,
    playStart: t.playStart,
    playEnd: t.playEnd,
  };
}

/** Drops internal markers the model sometimes puts in transcripts, e.g. "[catch-up>" after a resumed session. */
export function cleanTranscript(text: string, tidy = true): string {
  const t = text.replace(/\[[\w-]+>/g, ' ');
  return tidy ? t.replace(/\s+/g, ' ').trim() : t;
}
const clean = (text: string) => cleanTranscript(text);
