/**
 * Messages between the extension's pieces.
 *
 *   popup ──tabs.sendMessage──► bridge (isolated content script)
 *   bridge ──runtime.sendMessage──► background (creates the offscreen doc)
 *   bridge ◄══ Port "outgoing" ══► offscreen (mic → Gemini → audio)
 *   bridge ◄──window.postMessage──► page script (MAIN world, owns Meet's mic)
 */

export const PORT_OUTGOING = 'outgoing';
/** Tag on window.postMessage traffic so we ignore Meet's own messages. */
export const PAGE_TAG = '__meetTranslate';

// popup → bridge
export type PopupRequest =
  | { type: 'status' }
  | { type: 'start'; target: string; voice: string; chunkMs?: number; instruction?: string }
  | { type: 'stop' };

export interface BridgeState {
  status: 'idle' | 'starting' | 'translating' | 'error';
  target: string | null;
  /** How many Meet mic streams the page script has replaced so far. */
  micHooks: number;
  voice: string;
  /** Per utterance, ms: speech start → first translation; speech end → last translation. */
  timings: { start: number[]; tail: number[] };
  playback: PlaybackStats | null;
  error: string | null;
  errorCode: 'mic-permission' | null;
  lastCaption: { heard: string; said: string };
}

/** Reported by the page script: how smoothly translated audio plays. */
export interface PlaybackStats {
  /** Times the buffer ran dry mid-speech (audible as a gap / stutter). */
  underruns: number;
  underrunMs: number;
  /** Current playback buffer (adapts upward after underruns). */
  leadMs: number;
  /** Median offscreen → page delivery time of audio chunks. */
  deliveryMs: number;
}

// bridge → background
export type BackgroundRequest = { type: 'ensure-offscreen' };

// bridge ⇄ offscreen over the port
export type ToOffscreen = { type: 'start'; target: string; voice: string; chunkMs?: number; instruction?: string };
export type FromOffscreen =
  | { type: 'ready' }
  | { type: 'audio'; data: string; sentAt: number } // base64 PCM16 @ 24 kHz; Date.now()
  | { type: 'timing'; kind: 'start' | 'tail'; ms: number }
  | { type: 'caption'; heard?: string; said?: string }
  | { type: 'error'; message: string; code?: 'mic-permission' }
  | { type: 'closed'; reason: string };

// bridge ⇄ page script
export type ToPage =
  | { type: 'translating'; on: boolean }
  | { type: 'audio'; data: string; sentAt: number };
export type FromPage = { type: 'mic-hooked'; count: number } | ({ type: 'playback' } & PlaybackStats);
