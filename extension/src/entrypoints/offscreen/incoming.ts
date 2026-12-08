import { OUTPUT_SAMPLE_RATE } from '@/lib/config';
import { LiveTranslateSession, capturePcm, type TokenSource } from '@/lib/live-session';
import { base64ToFloat32, int16ToBase64, rms, rmsBase64 } from '@/lib/pcm';
import type { FromOffscreen, IncomingConfig } from '@/lib/protocol';
import { OUTPUT_THRESHOLD, TurnTracker, type Turn } from '@/lib/turn-tracker';
import { debug, record } from './debug';

/** Start each burst this far ahead so a late chunk doesn't cause a gap. */
const LEAD_S = 0.1;
const AUDIBLE = 0.01;

/**
 * Incoming: the others → me.
 *
 *   Meet tab audio (chrome.tabCapture) ─► 16 kHz PCM ─► Gemini Live translate ─► 24 kHz PCM ─► my speakers
 *
 * Capturing a tab mutes it for me, and on purpose we don't play the original
 * back: it arrives ~3 s before its translation, so hearing both means two
 * voices talking over each other. The catch: someone already speaking my
 * language gets no translation (the model stays silent), so I hear nothing
 * from them. Meet never plays my own voice to me, so my outgoing translation
 * doesn't loop back in.
 * The others' translation is heard in my headphones only; with speakers, my
 * mic would pick it up and translate it back.
 */
export class IncomingTranslator {
  private stream: MediaStream | null = null;
  private capture: { stop(): void } | null = null;
  private live: LiveTranslateSession | null = null;
  private ctx: AudioContext | null = null;
  private nextPlayTime = 0;
  private turns: TurnTracker;
  private stopped = false;

  constructor(
    private tokens: TokenSource,
    private cfg: IncomingConfig,
    private chunkMs: number,
    private send: (m: FromOffscreen) => void,
  ) {
    this.turns = new TurnTracker(chunkMs);
  }

  async start() {
    // 1. Meet's tab audio. The stream id came from chrome.tabCapture in the
    //    side panel (needs the user to have clicked the extension on this tab).
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: this.cfg.streamId } },
    } as unknown as MediaStreamConstraints);
    if (this.stopped) return this.release();

    // 2. Playback for the translation only. The original stays muted.
    this.ctx = new AudioContext();
    await this.ctx.resume();

    // 3. Translator into my language.
    this.live = new LiveTranslateSession(
      { tokens: this.tokens, target: this.cfg.target, voice: this.cfg.voice, chunkMs: this.chunkMs, label: 'incoming' },
      {
        onAudio: (data) => this.onModelAudio(data),
        onText: (heard, said) => this.onModelText(heard, said),
        onReconnecting: (attempt, reason) => this.send({ type: 'reconnecting', attempt, reason, dir: 'in' }),
        onReconnected: (ms, reason, resumed) => this.send({ type: 'reconnected', ms, reason, resumed, dir: 'in' }),
        onVoiceChanged: (voice, ms) => this.send({ type: 'voice-changed', voice, ms, dir: 'in' }),
        onFailed: (message, code) => this.send({ type: 'error', message, code }),
      },
    );
    debug.dropIncoming = () => this.live?.drop();
    await this.live.open();
    if (this.stopped) return this.release();

    // 4. Tab audio → 16 kHz worklet → model.
    this.capture = await capturePcm(this.stream, this.chunkMs, (buf) => this.onTabChunk(buf));
    console.info(`[MeetTranslate] incoming → ${this.cfg.target}, voice ${this.cfg.voice}`);
    this.send({ type: 'ready', dir: 'in' });
  }

  private onTabChunk(buf: ArrayBuffer) {
    if (this.stopped) return;
    this.report(this.turns.onMic(rms(new Int16Array(buf)), Date.now()));
    this.live?.sendAudio(int16ToBase64(buf));
  }

  private onModelAudio(data: string) {
    if (this.stopped || !this.ctx) return;
    const level = rmsBase64(data);
    const turnId = this.turns.onOutput(level, Date.now());
    record(debug.in, data, level);
    this.play(data, level >= OUTPUT_THRESHOLD ? turnId : null);
  }

  private onModelText(heard: string | undefined, said: string | undefined) {
    if (this.stopped) return;
    if (heard) this.turns.onHeard(heard);
    if (said) this.turns.onSaid(said, Date.now());
    this.send({ type: 'caption', heard, said, dir: 'in' });
  }

  /** Gapless playback, like the Meet page's player but local and simpler. */
  private play(b64: string, turnId: number | null) {
    const ctx = this.ctx!;
    const samples = base64ToFloat32(b64);
    if (!samples.length) return;
    const buffer = ctx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    const at = Math.max(this.nextPlayTime, now + LEAD_S);
    src.start(at);
    this.nextPlayTime = at + buffer.duration;

    // Where the audible part of this chunk falls, for the log.
    let first = -1;
    let last = -1;
    for (let i = 0; i < samples.length; i++) {
      if (Math.abs(samples[i]!) > AUDIBLE) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0 || turnId === null) return;
    const start = at + first / OUTPUT_SAMPLE_RATE;
    const end = at + (last + 1) / OUTPUT_SAMPLE_RATE;
    const wall = (t: number) => Math.round(Date.now() + (t - now) * 1000);
    this.turns.onPlayed(turnId, wall(start), wall(end));
  }

  setVoice(voice: string) {
    if (voice === this.cfg.voice || this.stopped) return;
    this.cfg.voice = voice;
    this.live?.setVoice(voice);
  }

  private report(turns: Turn[]) {
    for (const turn of turns) {
      const lag = turn.playStart && turn.playStart - turn.speechStart;
      console.info(`[MeetTranslate] incoming turn: "${turn.heard}" → "${turn.said}" (start lag ${lag ?? '-'} ms)`);
      this.send({ type: 'turn', turn, dir: 'in' });
    }
  }

  stop() {
    if (this.stopped) return;
    this.report(this.turns.closeAll());
    this.stopped = true;
    this.release();
  }

  /** Ends the tab capture, which also un-mutes the tab for me. */
  private release() {
    this.capture?.stop();
    this.live?.close();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => {});
  }
}
