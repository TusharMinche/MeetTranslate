import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { INPUT_SAMPLE_RATE, MODEL } from '@/lib/config';
import { LagMeter } from '@/lib/lag-meter';
import { int16ToBase64, rms } from '@/lib/pcm';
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
    if (msg.type !== 'start') return;
    translator?.stop();
    translator = new OutgoingTranslator(msg.target, send);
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
  private lag = new LagMeter();

  constructor(
    private target: string,
    private send: (m: FromOffscreen) => void,
  ) {}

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
    this.node = new AudioWorkletNode(this.ctx, 'pcm-capture');
    this.node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => this.onMicChunk(e.data);
    source.connect(this.node);
    // Keep the worklet in the rendered graph without playing the mic aloud.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);

    console.info('[MeetTranslate] outgoing translation → %s, context %s', this.target, this.ctx.state);
    this.send({ type: 'ready' });
  }

  private onMicChunk(buf: ArrayBuffer) {
    if (this.stopped || !this.session) return;
    this.lag.onMic(rms(new Int16Array(buf)), performance.now());
    this.session.sendRealtimeInput({
      audio: { data: int16ToBase64(buf), mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}` },
    });
  }

  private onModelMessage(m: LiveServerMessage) {
    const c = m.serverContent;
    if (!c) return;
    for (const p of c.modelTurn?.parts ?? []) {
      if (!p.inlineData?.data) continue;
      const ms = this.lag.onTranslatedAudio(performance.now());
      if (ms !== null) {
        console.info('[MeetTranslate] lag %d ms', ms);
        this.send({ type: 'lag', ms });
      }
      this.send({ type: 'audio', data: p.inlineData.data });
    }
    const heard = c.inputTranscription?.text;
    const said = c.outputTranscription?.text;
    if (heard || said) this.send({ type: 'caption', heard, said });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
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
