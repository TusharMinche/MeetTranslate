import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { CHUNK_MS, INPUT_SAMPLE_RATE, MODEL, defaultVoice, type VoiceEngine } from '@/lib/config';
import { checkTts, createTts, type TtsEngine } from '@/lib/tts';
import { TurnTracker, cleanTranscript, type Turn } from '@/lib/turn-tracker';
import { int16ToBase64, rms, rmsBase64 } from '@/lib/pcm';
import { PORT_OUTGOING, type FromOffscreen, type ToOffscreen } from '@/lib/protocol';

/**
 * The offscreen document: a hidden extension page that lives as long as the
 * extension needs it and, unlike the service worker, has Web Audio,
 * getUserMedia and a long-lived WebSocket.
 *
 * Outgoing pipeline:  real mic ─► AudioWorklet (16 kHz PCM, 100 ms chunks)
 *                     ─► Gemini Live translate ─► 24 kHz PCM ─► port ─► Meet tab
 *
 * With a paid voice engine (ElevenLabs / Sarvam) Gemini's audio is dropped and
 * its translated text goes to that service instead:
 *                     Gemini text ─► TTS WebSocket ─► 24 kHz PCM ─► port ─► Meet tab
 *
 * DEV ONLY: the API key is inlined from extension/.env.local at build time.
 * Step 3 replaces it with short-lived ephemeral tokens from our backend.
 */
const apiKey = import.meta.env.WXT_GEMINI_API_KEY as string | undefined;

/**
 * Debug trace for tests and DevTools (offscreen console → `__mtDebug`): when
 * each translated chunk arrived and how long it plays. If chunks arrive slower
 * than they play, gaps are the model's pacing, not our playback.
 */
const debug = {
  arrivals: [] as { t: number; ms: number; level: number }[],
  pcm: [] as string[],
  dropSession: () => {},
  reset() {
    this.arrivals = [];
    this.pcm = [];
  },
};
(globalThis as unknown as { __mtDebug: typeof debug }).__mtDebug = debug;
const DEBUG_MAX_CHUNKS = 3000; // a few minutes of audio

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_OUTGOING) return;
  let translator: OutgoingTranslator | null = null;
  const send = (m: FromOffscreen) => {
    try {
      port.postMessage(m);
    } catch {
      /* port already closed */
    }
  };
  port.onMessage.addListener((msg: ToOffscreen) => {
    if (msg.type === 'played') return translator?.onPlayed(msg.turnId, msg.start, msg.end);
    if (msg.type === 'set-voice') return translator?.setVoice(msg.voice);
    if (msg.type === 'stop') {
      translator?.stop(); // sends the last open turn
      return port.disconnect();
    }
    translator?.stop();
    translator = new OutgoingTranslator(msg.target, msg.engine ?? 'gemini', msg.voice, msg.chunkMs ?? CHUNK_MS, msg.instruction ?? '', send);
    translator.start().catch((e) => {
      translator?.stop();
      send(describeError(e));
    });
  });
  port.onDisconnect.addListener(() => translator?.stop());
});

/**
 * Reconnect policy. Preview Live sessions drop now and then (close code 1006
 * seen several times a day), connections end after ~10 min anyway (the server
 * warns with goAway first), so the session is replaceable while the mic and
 * the Meet stream keep running.
 */
const RETRY_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000];
/** Mic audio kept while disconnected and sent once reconnected (100 ms chunks). */
const BUFFER_MAX_MS = 3000;
/** Paid voices: say the queued text if no new text arrives for this long. */
const TTS_PAUSE_FLUSH_MS = 400;

class OutgoingTranslator {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private session: Session | null = null;
  /** Bumped per session, so callbacks from a replaced session are ignored. */
  private generation = 0;
  private reconnecting = false;
  /** Mic chunks (base64) captured while there's no session. */
  private pending: string[] = [];
  /** Latest session-resumption handle: lets a new connection continue the old session's context. */
  private resumeHandle: string | undefined;
  private resumptionSupported = true;
  private stopped = false;
  private turns: TurnTracker;
  private ai: GoogleGenAI | null = null;
  /** Paid voice engine reading Gemini's text aloud; null = Gemini's own voice. */
  private tts: TtsEngine | null = null;
  /** Turn that owns the latest audible Gemini audio; TTS audio is tagged with it. */
  private ttsTurnId: number | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Odd trailing byte of a TTS chunk (a 16-bit sample split across messages). */
  private ttsCarry: Uint8Array | null = null;

  constructor(
    private target: string,
    private engine: VoiceEngine,
    private voice: string,
    private chunkMs: number,
    private instruction: string,
    private send: (m: FromOffscreen) => void,
  ) {
    this.turns = new TurnTracker(chunkMs);
    debug.reset();
    // Tests (and you, from the offscreen console) can simulate a dropped connection.
    debug.dropSession = () => this.session?.close();
  }

  async start() {
    if (!apiKey) throw new Error('No API key: set WXT_GEMINI_API_KEY in extension/.env.local and rebuild.');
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

    // 2. Connect to the model before sending audio.
    this.ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } });
    this.session = await this.openSession();
    if (this.stopped) return this.session.close();

    // 3. Mic → 16 kHz worklet → model. A 16 kHz context makes Chrome do the
    //    48 kHz → 16 kHz resampling for us.
    this.ctx = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
    await this.ctx.audioWorklet.addModule(browser.runtime.getURL('/pcm-capture.js'));
    await this.ctx.resume();
    const source = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'pcm-capture', { processorOptions: { chunkMs: this.chunkMs } });
    this.node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => this.onMicChunk(e.data);
    source.connect(this.node);
    // Keep the worklet in the rendered graph without playing the mic aloud.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);

    console.info(
      `[MeetTranslate] outgoing → ${this.target}, ${this.engine} voice ${this.voice}, ${this.chunkMs} ms chunks, context ${this.ctx.state}`,
    );
    this.send({ type: 'ready' });
  }

  /** Opens a Live session. Its callbacks only act while it is the current one. */
  private async openSession(): Promise<Session> {
    const gen = ++this.generation;
    const isCurrent = () => gen === this.generation && !this.stopped;
    return this.ai!.live.connect({
      model: MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // echoTargetLanguage: false → if I already speak the target language
        // the model stays silent instead of repeating me.
        translationConfig: { targetLanguageCode: this.target, echoTargetLanguage: false },
        // Gemini always produces audio; with a paid engine it's ignored, so
        // any preset will do there.
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: this.engine === 'gemini' ? this.voice : defaultVoice('gemini') },
          },
        },
        // Audio-only Live sessions end after ~15 min; a sliding context
        // window lets them run indefinitely (translation needs little context).
        contextWindowCompression: { slidingWindow: {} },
        // Ask for resumption handles; reconnect with the latest one.
        ...(this.resumptionSupported && { sessionResumption: { handle: this.resumeHandle } }),
        // Only translation guidance is honoured (glossary, register).
        ...(this.instruction && { systemInstruction: this.instruction }),
      },
      callbacks: {
        // Messages from a session being replaced are still valid translation.
        onmessage: (m) => !this.stopped && this.onModelMessage(m, isCurrent()),
        onerror: (e) => console.warn('[MeetTranslate] Gemini error', e.message ?? e.type),
        onclose: (e) => {
          if (!isCurrent()) return;
          const reason = `${e.code}${e.reason ? ` ${e.reason}` : ''}`;
          console.warn(`[MeetTranslate] session closed: ${reason}`);
          this.session = null;
          void this.reconnect(`connection closed (${reason})`);
        },
      },
    });
  }

  /**
   * Replace the session. Retries with backoff; mic audio is buffered
   * meanwhile. On goAway the old session keeps working until the new one is
   * ready, so nothing is lost.
   */
  private async reconnect(why: string, kind: 'drop' | 'voice' = 'drop') {
    if (this.reconnecting || this.stopped) return;
    this.reconnecting = true;
    const t0 = Date.now();
    let lastError = why;
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length && !this.stopped; attempt++) {
      if (RETRY_DELAYS_MS[attempt]) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      if (this.stopped) break;
      if (kind === 'drop') this.send({ type: 'reconnecting', attempt: attempt + 1, reason: why });
      try {
        const next = await this.openSession();
        if (this.stopped) {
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
        for (const data of this.pending.splice(0)) this.sendAudio(data);
        const ms = Date.now() - t0;
        console.info(`[MeetTranslate] reconnected in ${ms} ms (${why})`);
        if (kind === 'voice') this.send({ type: 'voice-changed', voice: this.voice, ms });
        else this.send({ type: 'reconnected', ms, reason: why, resumed: !!this.resumeHandle });
        this.reconnecting = false;
        return;
      } catch (e) {
        lastError = (e as Error)?.message ?? String(e);
        console.warn(`[MeetTranslate] reconnect attempt ${attempt + 1} failed: ${lastError}`);
        // A stale or unsupported handle can make every attempt fail: drop it.
        if (this.resumeHandle) this.resumeHandle = undefined;
        else if (attempt >= 1) this.resumptionSupported = false;
      }
    }
    this.reconnecting = false;
    if (!this.stopped) this.send({ type: 'error', message: `Lost the translator and could not reconnect: ${lastError}` });
  }

  private onMicChunk(buf: ArrayBuffer) {
    if (this.stopped) return;
    this.report(this.turns.onMic(rms(new Int16Array(buf)), Date.now()));
    const data = int16ToBase64(buf);
    // During a goAway handover the old session still works, so keep using it.
    if (this.session) this.sendAudio(data);
    else {
      this.pending.push(data);
      const max = Math.ceil(BUFFER_MAX_MS / this.chunkMs);
      if (this.pending.length > max) this.pending.splice(0, this.pending.length - max);
    }
  }

  private sendAudio(data: string) {
    try {
      this.session?.sendRealtimeInput({ audio: { data, mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}` } });
    } catch {
      /* socket closing; onclose will reconnect */
    }
  }

  private onModelMessage(m: LiveServerMessage, fromCurrent: boolean) {
    if (fromCurrent && m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = m.sessionResumptionUpdate.newHandle;
    }
    if (fromCurrent && m.goAway) {
      console.info(`[MeetTranslate] server goAway (time left ${m.goAway.timeLeft ?? '?'})`);
      void this.reconnect('server asked to reconnect (goAway)');
    }
    const c = m.serverContent;
    if (!c) return;
    for (const p of c.modelTurn?.parts ?? []) {
      const data = p.inlineData?.data;
      if (!data) continue;
      const now = performance.now();
      const level = rmsBase64(data);
      // The model streams silent audio between phrases; the tracker only
      // counts audible chunks as "translation is speaking".
      const turnId = this.turns.onOutput(level, Date.now());
      if (this.tts) {
        // Gemini's audio still drives turn tracking (it streams in real time),
        // but Meet hears the paid voice instead.
        if (turnId !== null) this.ttsTurnId = turnId;
        continue;
      }
      if (debug.arrivals.length < DEBUG_MAX_CHUNKS) {
        // base64 length * 3/4 = bytes; 2 bytes per sample at 24 kHz.
        debug.arrivals.push({ t: Math.round(now), ms: (data.length * 0.75) / 2 / 24, level: +level.toFixed(4) });
        debug.pcm.push(data);
      }
      this.send({ type: 'audio', data, sentAt: Date.now(), turnId });
    }
    const heard = c.inputTranscription?.text;
    const said = c.outputTranscription?.text;
    if (heard) this.turns.onHeard(heard);
    if (said) this.turns.onSaid(said, Date.now());
    if (said && this.tts) this.speakText(said);
    if (heard || said) this.send({ type: 'caption', heard, said });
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
    if (debug.arrivals.length < DEBUG_MAX_CHUNKS) {
      debug.arrivals.push({ t: Math.round(performance.now()), ms: bytes.length / 2 / 24, level: +rmsBase64(data).toFixed(4) });
      debug.pcm.push(data);
    }
    this.send({ type: 'audio', data, sentAt: Date.now(), turnId: this.ttsTurnId });
  }

  /**
   * Switch voice mid-call. The voice is fixed per Live session, so open a new
   * session with the new voice and hand over to it (the old one keeps
   * translating until the new one is ready). A resumption handle belongs to
   * the old configuration, so start fresh. Best done between sentences: a
   * sentence in flight on the old session is cut off at the handover.
   */
  setVoice(voice: string) {
    if (voice === this.voice || this.stopped) return;
    this.voice = voice;
    if (this.tts) {
      // Paid engines: the next sentence opens a connection with the new voice.
      this.tts.setVoice(voice);
      this.send({ type: 'voice-changed', voice, ms: 0 });
      return;
    }
    this.resumeHandle = undefined;
    void this.reconnect(`switching voice to ${voice}`, 'voice');
  }

  onPlayed(turnId: number, start: number, end: number) {
    this.turns.onPlayed(turnId, start, end);
  }

  private report(turns: Turn[]) {
    for (const turn of turns) {
      const lag = turn.playStart && turn.playStart - turn.speechStart;
      console.info(`[MeetTranslate] turn: "${turn.heard}" → "${turn.said}" (start lag ${lag ?? '-'} ms)`);
      this.send({ type: 'turn', turn });
    }
  }

  stop() {
    if (this.stopped) return;
    this.report(this.turns.closeAll());
    this.stopped = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.tts?.close();
    this.node?.port.close();
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => {});
    try {
      this.session?.close();
    } catch {
      /* already closed */
    }
  }
}

function describeError(e: unknown): FromOffscreen {
  const err = e as { name?: string; message?: string };
  if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
    return {
      type: 'error',
      code: 'mic-permission',
      message: 'The extension has no microphone permission yet. Use "Allow microphone" in the popup.',
    };
  }
  return { type: 'error', message: err?.message ?? String(e) };
}
