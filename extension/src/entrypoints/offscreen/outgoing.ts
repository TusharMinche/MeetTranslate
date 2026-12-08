import { defaultVoice, type VoiceEngine } from '@/lib/config';
import { LiveTranslateSession, capturePcm, type TokenSource } from '@/lib/live-session';
import { int16ToBase64, rms, rmsBase64 } from '@/lib/pcm';
import type { FromOffscreen } from '@/lib/protocol';
import { checkTts, createTts, type TtsEngine } from '@/lib/tts';
import { TurnTracker, cleanTranscript, type Turn } from '@/lib/turn-tracker';
import { debug, record } from './debug';

/** Paid voices: say the queued text if no new text arrives for this long. */
const TTS_PAUSE_FLUSH_MS = 400;

/**
 * Outgoing: my voice → the others.
 *
 *   real mic ─► 16 kHz PCM ─► Gemini Live translate ─► 24 kHz PCM ─► port ─► Meet tab
 *
 * With a paid voice engine (ElevenLabs / Sarvam) Gemini's audio is dropped and
 * its translated text goes to that service instead:
 *
 *   Gemini text ─► TTS WebSocket ─► 24 kHz PCM ─► port ─► Meet tab
 */
export class OutgoingTranslator {
  private stream: MediaStream | null = null;
  private capture: { stop(): void } | null = null;
  private live: LiveTranslateSession | null = null;
  private stopped = false;
  private turns: TurnTracker;
  /** Paid voice engine reading Gemini's text aloud; null = Gemini's own voice. */
  private tts: TtsEngine | null = null;
  /** Turn that owns the latest audible Gemini audio; TTS audio is tagged with it. */
  private ttsTurnId: number | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Odd trailing byte of a TTS chunk (a 16-bit sample split across messages). */
  private ttsCarry: Uint8Array | null = null;

  constructor(
    private tokens: TokenSource,
    private target: string,
    private engine: VoiceEngine,
    private voice: string,
    private chunkMs: number,
    private instruction: string,
    private send: (m: FromOffscreen) => void,
  ) {
    this.turns = new TurnTracker(chunkMs);
  }

  async start() {
    const ttsProblem = checkTts(this.engine, this.target);
    if (ttsProblem) throw new Error(ttsProblem);
    if (this.engine !== 'gemini') {
      this.tts = createTts(this.engine, this.target, this.voice, {
        onAudio: (data) => this.onTtsAudio(data),
        onNotice: (text) => this.send({ type: 'notice', text }),
      });
    }

    // 1. Real mic. This is the extension's own mic permission (granted once on
    //    the mic-permission page), separate from Meet's.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });

    // 2. Connect to the model before sending audio. Gemini always produces
    //    audio; with a paid engine it's ignored, so any preset will do there.
    this.live = new LiveTranslateSession(
      {
        tokens: this.tokens,
        target: this.target,
        voice: this.engine === 'gemini' ? this.voice : defaultVoice('gemini'),
        instruction: this.instruction,
        chunkMs: this.chunkMs,
        label: 'outgoing',
      },
      {
        onAudio: (data) => this.onModelAudio(data),
        onText: (heard, said) => this.onModelText(heard, said),
        onReconnecting: (attempt, reason) => this.send({ type: 'reconnecting', attempt, reason }),
        onReconnected: (ms, reason, resumed) => this.send({ type: 'reconnected', ms, reason, resumed }),
        onVoiceChanged: (voice, ms) => this.send({ type: 'voice-changed', voice, ms }),
        onFailed: (message, code) => this.send({ type: 'error', message, code }),
      },
    );
    debug.dropSession = () => this.live?.drop();
    await this.live.open();
    if (this.stopped) return this.live.close();

    // 3. Mic → 16 kHz worklet → model.
    this.capture = await capturePcm(this.stream, this.chunkMs, (buf) => this.onMicChunk(buf));
    console.info(`[MeetTranslate] outgoing → ${this.target}, ${this.engine} voice ${this.voice}, ${this.chunkMs} ms chunks`);
    this.send({ type: 'ready', dir: 'out' });
  }

  private onMicChunk(buf: ArrayBuffer) {
    if (this.stopped) return;
    this.report(this.turns.onMic(rms(new Int16Array(buf)), Date.now()));
    this.live?.sendAudio(int16ToBase64(buf));
  }

  private onModelAudio(data: string) {
    if (this.stopped) return;
    const level = rmsBase64(data);
    // The model streams silent audio between phrases; the tracker only
    // counts audible chunks as "translation is speaking".
    const turnId = this.turns.onOutput(level, Date.now());
    if (this.tts) {
      // Gemini's audio still drives turn tracking (it streams in real time),
      // but Meet hears the paid voice instead.
      if (turnId !== null) this.ttsTurnId = turnId;
      return;
    }
    record(debug.out, data, level);
    this.send({ type: 'audio', data, sentAt: Date.now(), turnId });
  }

  private onModelText(heard: string | undefined, said: string | undefined) {
    if (this.stopped) return;
    if (heard) this.turns.onHeard(heard);
    if (said) this.turns.onSaid(said, Date.now());
    if (said && this.tts) this.speakText(said);
    this.send({ type: 'caption', heard, said });
  }

  /**
   * Feed translated text to the paid voice as it streams in. Flush at the end
   * of a sentence, or after a short pause in the text (the model pauses
   * mid-sentence for Hindi/Marathi, and waiting for a full stop there would
   * add seconds).
   */
  private speakText(fragment: string) {
    const text = cleanTranscript(fragment, false);
    if (!text.trim()) return;
    this.tts!.speak(text);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (/[.?!।॥]["')\]]?\s*$/.test(text)) this.tts!.flush();
    else this.flushTimer = setTimeout(() => this.tts?.flush(), TTS_PAUSE_FLUSH_MS);
  }

  private onTtsAudio(b64: string) {
    if (this.stopped) return;
    let bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    if (this.ttsCarry) {
      const joined = new Uint8Array(this.ttsCarry.length + bytes.length);
      joined.set(this.ttsCarry);
      joined.set(bytes, this.ttsCarry.length);
      bytes = joined;
      this.ttsCarry = null;
    }
    if (bytes.length % 2) {
      this.ttsCarry = bytes.slice(-1);
      bytes = bytes.slice(0, -1);
    }
    if (!bytes.length) return;
    const data = int16ToBase64(bytes.buffer);
    record(debug.out, data, rmsBase64(data));
    this.send({ type: 'audio', data, sentAt: Date.now(), turnId: this.ttsTurnId });
  }

  /** Switch voice mid-call: Gemini reconnects with it; paid engines switch at the next sentence. */
  setVoice(voice: string) {
    if (voice === this.voice || this.stopped) return;
    this.voice = voice;
    if (this.tts) {
      this.tts.setVoice(voice);
      this.send({ type: 'voice-changed', voice, ms: 0 });
    } else this.live?.setVoice(voice);
  }

  onPlayed(turnId: number, start: number, end: number) {
    this.turns.onPlayed(turnId, start, end);
  }

  private report(turns: Turn[]) {
    for (const turn of turns) {
      const lag = turn.playStart && turn.playStart - turn.speechStart;
      console.info(`[MeetTranslate] outgoing turn: "${turn.heard}" → "${turn.said}" (start lag ${lag ?? '-'} ms)`);
      this.send({ type: 'turn', turn });
    }
  }

  stop() {
    if (this.stopped) return;
    this.report(this.turns.closeAll());
    this.stopped = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.tts?.close();
    this.capture?.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.live?.close();
  }
}
