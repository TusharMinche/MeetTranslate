import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { CHUNK_MS, INPUT_SAMPLE_RATE, MODEL } from '@/lib/config';
import { TurnTracker, type Turn } from '@/lib/turn-tracker';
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
    if (msg.type === 'stop') {
      translator?.stop(); // sends the last open turn
      return port.disconnect();
    }
    translator?.stop();
    translator = new OutgoingTranslator(msg.target, msg.voice, msg.chunkMs ?? CHUNK_MS, msg.instruction ?? '', send);
    translator.start().catch((e) => {
      translator?.stop();
      send(describeError(e));
    });
  });
  port.onDisconnect.addListener(() => translator?.stop());
});

class OutgoingTranslator {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private session: Session | null = null;
  private stopped = false;
  private turns: TurnTracker;

  constructor(
    private target: string,
    private voice: string,
    private chunkMs: number,
    private instruction: string,
    private send: (m: FromOffscreen) => void,
  ) {
    this.turns = new TurnTracker(chunkMs);
    debug.reset();
  }

  async start() {
    if (!apiKey) throw new Error('No API key: set WXT_GEMINI_API_KEY in extension/.env.local and rebuild.');

    // 1. Real mic. This is the extension's own mic permission (granted once on
    //    the mic-permission page), separate from Meet's.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });

    // 2. Connect to the model before sending audio.
    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } });
    this.session = await ai.live.connect({
      model: MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // echoTargetLanguage: false → if I already speak the target language
        // the model stays silent instead of repeating me.
        translationConfig: { targetLanguageCode: this.target, echoTargetLanguage: false },
        // No voice → the model imitates the speaker ("instant voice
        // replication"). A preset voice is steadier but isn't you.
        ...(this.voice && {
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
        }),
        // Audio-only Live sessions end after ~15 min; a sliding context
        // window lets them run indefinitely (translation needs little context).
        contextWindowCompression: { slidingWindow: {} },
        // Only translation guidance is honoured (glossary, register).
        ...(this.instruction && { systemInstruction: this.instruction }),
      },
      callbacks: {
        onmessage: (m) => this.onModelMessage(m),
        onerror: (e) => this.send({ type: 'error', message: `Gemini error: ${e.message ?? e.type}` }),
        onclose: (e) => {
          if (!this.stopped) this.send({ type: 'closed', reason: `${e.code} ${e.reason ?? ''}`.trim() });
        },
      },
    });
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
      `[MeetTranslate] outgoing → ${this.target}, voice ${this.voice || 'replication'}, ${this.chunkMs} ms chunks, context ${this.ctx.state}`,
    );
    this.send({ type: 'ready' });
  }

  private onMicChunk(buf: ArrayBuffer) {
    if (this.stopped || !this.session) return;
    this.report(this.turns.onMic(rms(new Int16Array(buf)), Date.now()));
    this.session.sendRealtimeInput({
      audio: { data: int16ToBase64(buf), mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}` },
    });
  }

  private onModelMessage(m: LiveServerMessage) {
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
    if (heard || said) this.send({ type: 'caption', heard, said });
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
    this.stopped = true;
    this.report(this.turns.closeAll());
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
