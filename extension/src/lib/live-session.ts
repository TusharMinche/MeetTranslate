import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { INPUT_SAMPLE_RATE, MODEL } from './config';

/**
 * One Gemini Live translate connection that keeps itself alive. Used twice
 * per call: outgoing (my mic → their language) and incoming (Meet's tab
 * audio → my language).
 *
 * Reconnect policy: preview Live sessions drop now and then (close code 1006
 * seen several times a day), and connections end after ~10 min anyway (the
 * server warns with goAway first). So the session is replaceable while the
 * audio keeps flowing: audio is buffered during the gap and the new
 * connection resumes the old one's context with a resumption handle.
 */
const RETRY_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000];
/** Audio kept while disconnected and sent once reconnected. */
const BUFFER_MAX_MS = 3000;

export interface LiveCallbacks {
  /** base64 PCM16 @ 24 kHz from the model. */
  onAudio(data: string): void;
  onText(heard: string | undefined, said: string | undefined): void;
  onReconnecting(attempt: number, reason: string): void;
  onReconnected(ms: number, reason: string, resumed: boolean): void;
  onVoiceChanged(voice: string, ms: number): void;
  /** Gave up reconnecting. */
  onFailed(message: string): void;
}

export interface LiveOptions {
  apiKey: string;
  target: string;
  voice: string;
  instruction?: string;
  chunkMs: number;
  /** Used in console logs: "outgoing" / "incoming". */
  label: string;
}

export class LiveTranslateSession {
  private ai: GoogleGenAI;
  private session: Session | null = null;
  /** Bumped per connection, so callbacks from a replaced one are ignored. */
  private generation = 0;
  private reconnecting = false;
  /** Audio chunks (base64) captured while there's no connection. */
  private pending: string[] = [];
  /** Latest session-resumption handle: lets a new connection continue the old one's context. */
  private resumeHandle: string | undefined;
  private resumptionSupported = true;
  private closed = false;

  constructor(
    private opts: LiveOptions,
    private cb: LiveCallbacks,
  ) {
    this.ai = new GoogleGenAI({ apiKey: opts.apiKey, httpOptions: { apiVersion: 'v1beta' } });
  }

  get voice() {
    return this.opts.voice;
  }

  async open() {
    this.session = await this.connect();
    if (this.closed) this.session.close();
  }

  /** Sends a 16 kHz PCM16 chunk, or buffers it while reconnecting. */
  sendAudio(data: string) {
    if (this.closed) return;
    // During a goAway handover the old connection still works, so keep using it.
    if (this.session) return this.send(data);
    this.pending.push(data);
    const max = Math.ceil(BUFFER_MAX_MS / this.opts.chunkMs);
    if (this.pending.length > max) this.pending.splice(0, this.pending.length - max);
  }

  /**
   * Switch voice mid-call. The voice is fixed per connection, so open a new
   * one with the new voice and hand over to it (the old one keeps translating
   * until the new one is ready). A resumption handle belongs to the old
   * configuration, so start fresh. A sentence in flight on the old
   * connection is cut off at the handover.
   */
  setVoice(voice: string) {
    if (voice === this.opts.voice || this.closed) return;
    this.opts.voice = voice;
    this.resumeHandle = undefined;
    void this.reconnect(`switching voice to ${voice}`, 'voice');
  }

  /** Test hook: simulate a dropped connection. */
  drop() {
    this.session?.close();
  }

  close() {
    this.closed = true;
    try {
      this.session?.close();
    } catch {
      /* already closed */
    }
  }

  private send(data: string) {
    try {
      this.session?.sendRealtimeInput({ audio: { data, mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}` } });
    } catch {
      /* socket closing; onclose will reconnect */
    }
  }

  /** Opens a connection. Its callbacks only act while it is the current one. */
  private async connect(): Promise<Session> {
    const gen = ++this.generation;
    const isCurrent = () => gen === this.generation && !this.closed;
    return this.ai.live.connect({
      model: MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // echoTargetLanguage: false → speech already in the target language
        // gets no translation (silence) instead of a repeat.
        translationConfig: { targetLanguageCode: this.opts.target, echoTargetLanguage: false },
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.opts.voice } } },
        // Audio-only Live sessions end after ~15 min; a sliding context
        // window lets them run indefinitely (translation needs little context).
        contextWindowCompression: { slidingWindow: {} },
        // Ask for resumption handles; reconnect with the latest one.
        ...(this.resumptionSupported && { sessionResumption: { handle: this.resumeHandle } }),
        // Only translation guidance is honoured (glossary, register).
        ...(this.opts.instruction && { systemInstruction: this.opts.instruction }),
      },
      callbacks: {
        // Messages from a connection being replaced are still valid translation.
        onmessage: (m) => !this.closed && this.onMessage(m, isCurrent()),
        onerror: (e) => console.warn(`[MeetTranslate] ${this.opts.label} Gemini error`, e.message ?? e.type),
        onclose: (e) => {
          if (!isCurrent()) return;
          const reason = `${e.code}${e.reason ? ` ${e.reason}` : ''}`;
          console.warn(`[MeetTranslate] ${this.opts.label} session closed: ${reason}`);
          this.session = null;
          void this.reconnect(`connection closed (${reason})`);
        },
      },
    });
  }

  /**
   * Replace the connection. Retries with backoff; audio is buffered
   * meanwhile. On goAway the old connection keeps working until the new one
   * is ready, so nothing is lost.
   */
  private async reconnect(why: string, kind: 'drop' | 'voice' = 'drop') {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = true;
    const t0 = Date.now();
    let lastError = why;
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length && !this.closed; attempt++) {
      if (RETRY_DELAYS_MS[attempt]) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      if (this.closed) break;
      if (kind === 'drop') this.cb.onReconnecting(attempt + 1, why);
      try {
        const next = await this.connect();
        if (this.closed) {
          next.close();
          break;
        }
        const old = this.session;
        this.session = next;
        try {
          old?.close(); // goAway case: retire the old connection
        } catch {
          /* already closed */
        }
        for (const data of this.pending.splice(0)) this.send(data);
        const ms = Date.now() - t0;
        console.info(`[MeetTranslate] ${this.opts.label} reconnected in ${ms} ms (${why})`);
        if (kind === 'voice') this.cb.onVoiceChanged(this.opts.voice, ms);
        else this.cb.onReconnected(ms, why, !!this.resumeHandle);
        this.reconnecting = false;
        return;
      } catch (e) {
        lastError = (e as Error)?.message ?? String(e);
        console.warn(`[MeetTranslate] ${this.opts.label} reconnect attempt ${attempt + 1} failed: ${lastError}`);
        // A stale or unsupported handle can make every attempt fail: drop it.
        if (this.resumeHandle) this.resumeHandle = undefined;
        else if (attempt >= 1) this.resumptionSupported = false;
      }
    }
    this.reconnecting = false;
    if (!this.closed) this.cb.onFailed(`Lost the ${this.opts.label} translator and could not reconnect: ${lastError}`);
  }

  private onMessage(m: LiveServerMessage, fromCurrent: boolean) {
    if (fromCurrent && m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = m.sessionResumptionUpdate.newHandle;
    }
    if (fromCurrent && m.goAway) {
      console.info(`[MeetTranslate] ${this.opts.label} server goAway (time left ${m.goAway.timeLeft ?? '?'})`);
      void this.reconnect('server asked to reconnect (goAway)');
    }
    const c = m.serverContent;
    if (!c) return;
    for (const p of c.modelTurn?.parts ?? []) {
      if (p.inlineData?.data) this.cb.onAudio(p.inlineData.data);
    }
    const heard = c.inputTranscription?.text;
    const said = c.outputTranscription?.text;
    if (heard || said) this.cb.onText(heard, said);
  }
}

/**
 * Streams a MediaStream as 16 kHz PCM16 chunks of `chunkMs`. A 16 kHz
 * AudioContext makes Chrome do the resampling for us.
 */
export async function capturePcm(stream: MediaStream, chunkMs: number, onChunk: (buf: ArrayBuffer) => void) {
  const ctx = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
  await ctx.audioWorklet.addModule(browser.runtime.getURL('/pcm-capture.js'));
  await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-capture', { processorOptions: { chunkMs } });
  node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => onChunk(e.data);
  source.connect(node);
  // Keep the worklet in the rendered graph without playing anything aloud.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  node.connect(mute).connect(ctx.destination);
  return {
    ctx,
    stop() {
      node.port.close();
      node.disconnect();
      source.disconnect();
      void ctx.close().catch(() => {});
    },
  };
}
