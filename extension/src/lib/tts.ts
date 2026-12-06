/**
 * Streaming text-to-speech for the paid voice engines. Gemini still does the
 * translating; these read its translated text aloud in a different voice.
 *
 *   Gemini outputTranscription ("क्या आप", " एक मिनट", …)
 *     ─► speak(fragment) … flush() at sentence end / pause
 *     ─► ElevenLabs or Sarvam WebSocket ─► 24 kHz PCM16 base64 ─► onAudio
 *
 * Both services return raw 16-bit PCM at 24 kHz, the same format Gemini
 * produces, so the Meet page plays it without changes.
 *
 * DEV ONLY: keys are inlined from extension/.env.local at build time, like the
 * Gemini key. Step 3 moves them to the backend.
 */
import type { VoiceEngine } from './config';

export interface TtsEngine {
  /** Queue translated text. Fragments may be partial words. */
  speak(text: string): void;
  /** Say whatever is queued now (end of sentence or a pause). */
  flush(): void;
  setVoice(voice: string): void;
  close(): void;
}

export interface TtsCallbacks {
  /** base64 PCM16 mono @ 24 kHz */
  onAudio(data: string): void;
  /** Non-fatal problem worth showing to the user. */
  onNotice(text: string): void;
}

export function createTts(engine: Exclude<VoiceEngine, 'gemini'>, target: string, voice: string, cb: TtsCallbacks): TtsEngine {
  return engine === 'elevenlabs' ? new ElevenLabsTts(target, voice, cb) : new SarvamTts(target, voice, cb);
}

/** Returns an error message if the engine can't run with this build / language. */
export function checkTts(engine: VoiceEngine, target: string): string | null {
  if (engine === 'elevenlabs' && !import.meta.env.WXT_ELEVENLABS_API_KEY)
    return 'No ElevenLabs key: set WXT_ELEVENLABS_API_KEY in extension/.env.local and rebuild.';
  if (engine === 'sarvam' && !import.meta.env.WXT_SARVAM_API_KEY)
    return 'No Sarvam key: set WXT_SARVAM_API_KEY in extension/.env.local and rebuild.';
  if (engine === 'sarvam' && !SARVAM_LANGUAGES.has(base(target)))
    return `Sarvam doesn't speak "${target}". It covers ${[...SARVAM_LANGUAGES].join(', ')}.`;
  return null;
}

const base = (code: string) => code.toLowerCase().split('-')[0] ?? '';

/**
 * One WebSocket that opens on first use and reopens after it closes (the
 * services hang up when idle). Text sent while connecting waits in a queue.
 */
abstract class SocketTts implements TtsEngine {
  private ws: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private queue: string[] = [];
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private failures = 0;

  constructor(
    protected target: string,
    protected voice: string,
    protected cb: TtsCallbacks,
  ) {}

  protected abstract connect(): Promise<WebSocket>;
  /** First message after the socket opens (voice, format…). */
  protected abstract hello(): string | null;
  protected abstract textMessage(text: string): string;
  protected abstract flushMessage(): string;
  protected abstract keepAliveMessage(): string;
  protected abstract keepAliveMs: number;
  /** Returns base64 PCM if the message carries audio. */
  protected abstract audioFrom(msg: unknown): string | null;
  protected abstract errorFrom(msg: unknown): string | null;
  protected abstract name: string;

  speak(text: string) {
    if (text) this.send(this.textMessage(text));
  }

  flush() {
    this.send(this.flushMessage());
  }

  setVoice(voice: string) {
    if (voice === this.voice) return;
    this.voice = voice;
    this.drop(); // the voice is fixed per connection; the next sentence reconnects
  }

  close() {
    this.closed = true;
    this.drop();
  }

  private send(msg: string) {
    if (this.closed) return;
    if (this.ws?.readyState === WebSocket.OPEN) return this.ws.send(msg);
    this.queue.push(msg);
    void this.open();
  }

  private async open() {
    if (this.opening || this.closed) return;
    this.opening = this.connect();
    try {
      const ws = await this.opening;
      if (this.closed) return ws.close();
      this.ws = ws;
      this.failures = 0;
      ws.onmessage = (e) => this.onMessage(e.data);
      ws.onclose = (e) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.stopKeepAlive();
        // 1000 = normal idle hang-up. Anything else is worth a note.
        if (!this.closed && e.code !== 1000) console.warn(`[MeetTranslate] ${this.name} closed ${e.code} ${e.reason}`);
      };
      const hello = this.hello();
      if (hello) ws.send(hello);
      for (const m of this.queue.splice(0)) ws.send(m);
      this.keepAlive = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(this.keepAliveMessage()), this.keepAliveMs);
    } catch (e) {
      this.failures++;
      const msg = `${this.name} voice failed: ${(e as Error)?.message ?? e}`;
      console.warn('[MeetTranslate]', msg);
      // Drop what was queued: it's stale by the time a retry would play it.
      this.queue = [];
      if (this.failures <= 3 || this.failures % 10 === 0) this.cb.onNotice(msg);
    } finally {
      this.opening = null;
    }
  }

  private onMessage(raw: unknown) {
    let msg: unknown;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    const audio = this.audioFrom(msg);
    if (audio) return this.cb.onAudio(audio);
    const err = this.errorFrom(msg);
    if (err) this.cb.onNotice(`${this.name}: ${err}`);
  }

  private stopKeepAlive() {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  private drop() {
    this.stopKeepAlive();
    this.queue = [];
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }
}

/** Opens a WebSocket and resolves once it's open (or rejects on failure). */
function openSocket(url: string, protocols?: string[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('could not connect'));
    ws.onclose = (e) => reject(new Error(`connection refused (${e.code}${e.reason ? ` ${e.reason}` : ''})`));
  });
}

// ─── ElevenLabs ──────────────────────────────────────────────────────────────

/**
 * ElevenLabs "stream-input" WebSocket with Flash v2.5 (~75–100 ms model time).
 * A browser WebSocket can't send the xi-api-key header, so we first mint a
 * single-use token over HTTPS (allowed by host_permissions) and pass it in the
 * URL. Flash v2.5 speaks English and Hindi but not Marathi.
 */
class ElevenLabsTts extends SocketTts {
  protected name = 'ElevenLabs';
  protected keepAliveMs = 15_000;
  private key = import.meta.env.WXT_ELEVENLABS_API_KEY as string;

  protected async connect() {
    const res = await fetch('https://api.elevenlabs.io/v1/single-use-token/tts_websocket', {
      method: 'POST',
      headers: { 'xi-api-key': this.key },
    });
    if (!res.ok) throw new Error(`token request ${res.status} ${(await res.text()).slice(0, 200)}`);
    const { token } = (await res.json()) as { token: string };
    const q = new URLSearchParams({
      model_id: 'eleven_flash_v2_5',
      output_format: 'pcm_24000',
      language_code: base(this.target),
      inactivity_timeout: '180',
      single_use_token: token,
    });
    return openSocket(`wss://api.elevenlabs.io/v1/text-to-speech/${this.voice}/stream-input?${q}`);
  }

  protected hello() {
    return JSON.stringify({
      text: ' ',
      voice_settings: { stability: 0.5, similarity_boost: 0.75, speed: 1.0 },
      // Start speaking after ~50 characters instead of the default 120: lower
      // delay, slightly less natural phrasing on the first chunk.
      generation_config: { chunk_length_schedule: [50, 120, 160, 250] },
    });
  }

  protected textMessage(text: string) {
    return JSON.stringify({ text });
  }

  protected flushMessage() {
    // An empty text would close the stream; a space plus flush forces out the buffer.
    return JSON.stringify({ text: ' ', flush: true });
  }

  protected keepAliveMessage() {
    return JSON.stringify({ text: ' ' });
  }

  protected audioFrom(msg: unknown) {
    return (msg as { audio?: string | null }).audio || null;
  }

  protected errorFrom(msg: unknown) {
    const m = msg as { error?: string; message?: string };
    return m.error ?? (m.message && !('audio' in (msg as object)) ? m.message : null) ?? null;
  }
}

// ─── Sarvam ──────────────────────────────────────────────────────────────────

const SARVAM_LANGUAGES = new Set(['hi', 'en', 'bn', 'gu', 'kn', 'mr', 'pa', 'ta', 'te', 'ml', 'od']);

/**
 * Sarvam Bulbul v3 streaming WebSocket. Browsers pass the key as a WebSocket
 * subprotocol ("api-subscription-key.<key>"). Asks for raw PCM (linear16) at
 * 24 kHz. Speaks 11 Indian languages including Marathi, and Indian English.
 */
class SarvamTts extends SocketTts {
  protected name = 'Sarvam';
  protected keepAliveMs = 30_000; // server hangs up after 60 s idle
  private key = import.meta.env.WXT_SARVAM_API_KEY as string;

  protected connect() {
    return openSocket('wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v3', [`api-subscription-key.${this.key}`]);
  }

  protected hello() {
    return JSON.stringify({
      type: 'config',
      data: {
        language_code: `${base(this.target)}-IN`,
        speaker: this.voice,
        pace: 1.0,
        output_audio_codec: 'linear16',
        speech_sample_rate: 24000,
        // Start after ~30 characters (the minimum) for the lowest delay.
        min_buffer_size: 30,
        max_chunk_length: 150,
      },
    });
  }

  protected textMessage(text: string) {
    return JSON.stringify({ type: 'text', data: { text } });
  }

  protected flushMessage() {
    return JSON.stringify({ type: 'flush' });
  }

  protected keepAliveMessage() {
    return JSON.stringify({ type: 'ping' });
  }

  protected audioFrom(msg: unknown) {
    const m = msg as { type?: string; data?: { audio?: string } };
    return m.type === 'audio' ? (m.data?.audio ?? null) : null;
  }

  protected errorFrom(msg: unknown) {
    const m = msg as { type?: string; data?: { message?: string } };
    return m.type === 'error' ? (m.data?.message ?? 'unknown error') : null;
  }
}
