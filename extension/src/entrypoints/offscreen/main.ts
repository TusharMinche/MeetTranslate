import { CHUNK_MS } from '@/lib/config';
import { TokenError, type TokenSource } from '@/lib/live-session';
import {
  PORT_CALL,
  type BackgroundRequest,
  type Direction,
  type FromOffscreen,
  type LiveTokenReply,
  type StartConfig,
  type ToOffscreen,
} from '@/lib/protocol';
import { debug } from './debug';
import { IncomingTranslator } from './incoming';
import { OutgoingTranslator } from './outgoing';

/**
 * The offscreen document: a hidden extension page that lives as long as the
 * extension needs it and, unlike the service worker, has Web Audio,
 * getUserMedia and long-lived WebSockets. It runs both directions of a call:
 *
 *   outgoing.ts  my mic ─► Gemini ─► the Meet tab's mic stream (the others hear it)
 *   incoming.ts  the Meet tab's audio ─► Gemini ─► my speakers
 *
 * One port per Meet tab; it lives exactly as long as translation is on.
 *
 * No API key here: each direction gets short-lived Gemini tokens from our
 * backend, through the background service worker (which can sign in).
 */
function tokenSource(dir: Direction): TokenSource {
  const ask = (m: BackgroundRequest) => browser.runtime.sendMessage(m);
  return {
    async get(target, voice) {
      const r = (await ask({ type: 'live-token', dir, target, voice })) as LiveTokenReply | undefined;
      if (r?.ok) return { token: r.token, expiresAt: r.expiresAt };
      const code = r?.code === 'signed-out' || r?.code === 'limit' ? r.code : null;
      // Signed out / out of minutes won't fix itself; a network blip might.
      throw new TokenError(r?.error ?? 'No reply from the extension.', code, code !== null);
    },
    end() {
      void ask({ type: 'end-session', dir }).catch(() => {});
    },
  };
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_CALL) return;
  let call: Call | null = null;
  const send = (m: FromOffscreen) => {
    try {
      port.postMessage(m);
    } catch {
      /* port already closed */
    }
  };
  port.onMessage.addListener((msg: ToOffscreen) => {
    if (msg.type === 'played') return call?.outgoing?.onPlayed(msg.turnId, msg.start, msg.end);
    if (msg.type === 'set-voice') {
      return msg.dir === 'in' ? call?.incoming?.setVoice(msg.voice) : call?.outgoing?.setVoice(msg.voice);
    }
    if (msg.type === 'stop') {
      call?.stop(); // sends the last open turns
      return port.disconnect();
    }
    call?.stop();
    const c = new Call(msg, send);
    call = c;
    c.start().catch((e) => {
      c.stop();
      send(describeError(e));
    });
  });
  port.onDisconnect.addListener(() => call?.stop());
});

/** Both directions of one call; either may be off. */
class Call {
  outgoing: OutgoingTranslator | null = null;
  incoming: IncomingTranslator | null = null;

  constructor(
    private cfg: StartConfig,
    private send: (m: FromOffscreen) => void,
  ) {}

  async start() {
    const { cfg, send } = this;
    const chunkMs = cfg.chunkMs ?? CHUNK_MS;
    debug.reset();
    if (cfg.outgoing !== false) {
      this.outgoing = new OutgoingTranslator(tokenSource('out'), cfg.target, cfg.engine, cfg.voice, chunkMs, cfg.instruction ?? '', send);
    }
    if (cfg.incoming) this.incoming = new IncomingTranslator(tokenSource('in'), cfg.incoming, chunkMs, send);
    if (!this.outgoing && !this.incoming) throw new Error('Nothing to translate: turn on at least one direction.');
    // In parallel: each connects to Gemini on its own (~0.5 s).
    await Promise.all([this.outgoing?.start(), this.incoming?.start()]);
  }

  stop() {
    this.outgoing?.stop();
    this.incoming?.stop();
  }
}

function describeError(e: unknown): FromOffscreen {
  if (e instanceof TokenError) return { type: 'error', message: e.message, code: e.code };
  const err = e as { name?: string; message?: string };
  if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
    return {
      type: 'error',
      code: 'mic-permission',
      message: 'The extension has no microphone permission yet. Use "Allow microphone" in the side panel.',
    };
  }
  if (err?.name === 'AbortError' || /tab capture|chromeMediaSource/i.test(err?.message ?? '')) {
    return { type: 'error', message: `Could not capture the Meet tab's audio: ${err?.message}. Click the MeetTranslate icon on the Meet tab, then start again.` };
  }
  return { type: 'error', message: err?.message ?? String(e) };
}
