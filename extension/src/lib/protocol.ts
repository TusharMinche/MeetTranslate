/**
 * Messages between the extension's pieces.
 *
 *   side panel ──tabs.sendMessage──► bridge (isolated content script)
 *   bridge ──runtime.sendMessage──► background (creates the offscreen doc)
 *   bridge ◄══ Port "call" ══► offscreen (both translators)
 *   bridge ◄──window.postMessage──► page script (MAIN world, owns Meet's mic)
 */

import type { VoiceEngine } from './config';
import type { Turn } from './turn-tracker';

export const PORT_CALL = 'call';
/** Tag on window.postMessage traffic so we ignore Meet's own messages. */
export const PAGE_TAG = '__meetTranslate';

// side panel → bridge
export type PopupRequest =
  | { type: 'status' }
  | ({ type: 'start' } & StartConfig)
  | { type: 'stop' }
  /** Change the voice mid-call (same engine). */
  | { type: 'set-voice'; voice: string; dir?: Direction };

/** 'out': my voice → the others. 'in': the others (Meet's tab audio) → me. */
export type Direction = 'out' | 'in';

export interface StartConfig {
  /** Translate my voice for the others. Default true. */
  outgoing?: boolean;
  /** Language the others hear, and who speaks it. */
  target: string;
  engine: VoiceEngine;
  voice: string;
  /** Translate the others for me: Meet's tab audio, captured via chrome.tabCapture. */
  incoming?: IncomingConfig;
  chunkMs?: number;
  instruction?: string;
}

export interface IncomingConfig {
  /** From chrome.tabCapture.getMediaStreamId; valid for a few seconds, single use. */
  streamId: string;
  /** My language. */
  target: string;
  /** Gemini preset voice. */
  voice: string;
}

/** The incoming side's live state. */
export interface IncomingState {
  status: 'starting' | 'translating' | 'reconnecting';
  target: string;
  voice: string;
  reconnects: number;
  timings: { start: number[]; tail: number[] };
  lastCaption: { heard: string; said: string };
}

export interface BridgeState {
  status: 'idle' | 'starting' | 'translating' | 'reconnecting' | 'error';
  /** Whether my voice is being translated (false = incoming only). */
  outgoing: boolean;
  /** null when incoming translation is off. */
  incoming: IncomingState | null;
  /** Successful reconnects this session. */
  reconnects: number;
  target: string | null;
  /** How many Meet mic streams the page script has replaced so far. */
  micHooks: number;
  engine: VoiceEngine;
  voice: string;
  /** Per turn, ms: speech start → translation starts playing; speech end → translation stops playing. */
  timings: { start: number[]; tail: number[] };
  playback: PlaybackStats | null;
  error: string | null;
  /** Non-fatal problem, e.g. the paid voice service failed once. */
  notice: string | null;
  errorCode: ErrorCode | null;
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

// bridge / offscreen / side panel → background
export type BackgroundRequest =
  | { type: 'ensure-offscreen' }
  /** A Gemini token for one direction, from our backend (offscreen can't sign in itself). */
  | { type: 'live-token'; dir: Direction; target: string; voice: string }
  /** Stop charging minutes for a direction. */
  | { type: 'end-session'; dir: Direction }
  /** Who is signed in, and today's minutes. `interactive` shows Google's sign-in window. */
  | { type: 'account'; interactive?: boolean }
  | { type: 'sign-out' };

export type ErrorCode = 'mic-permission' | 'signed-out' | 'limit';
export type BackendReply<T> = ({ ok: true } & T) | { ok: false; error: string; code: ErrorCode | null };
export type LiveTokenReply = BackendReply<{ token: string; expiresAt: number }>;
export type AccountReply = BackendReply<{ email: string; usedMinutes: number; limitMinutes: number }>;

/** Conversation log, kept in chrome.storage.local under LOG_KEY. */
export const LOG_KEY = 'conversationLog';
export type LogEntry =
  | { kind: 'session'; at: number; target: string; engine?: VoiceEngine; voice: string; outgoing?: boolean; incoming?: { target: string; voice: string } }
  /** dir 'in' = the others speaking, translated for me. Absent = outgoing. */
  | ({ kind: 'turn'; dir?: Direction } & Turn)
  | { kind: 'event'; at: number; text: string };

// bridge ⇄ offscreen over the port
export type ToOffscreen =
  | ({ type: 'start' } & StartConfig)
  /** Audible translation played into Meet from `start` to `end` (wall ms). */
  | { type: 'played'; turnId: number; start: number; end: number }
  /** Finish the open turn, send it, then disconnect. */
  | { type: 'stop' }
  | { type: 'set-voice'; voice: string; dir?: Direction };
/** `dir` absent = outgoing. */
export type FromOffscreen =
  | { type: 'ready'; dir?: Direction }
  /** base64 PCM16 @ 24 kHz; sentAt = Date.now(); turnId = owning turn, null if silent. */
  | { type: 'audio'; data: string; sentAt: number; turnId: number | null }
  | { type: 'turn'; turn: Turn; dir?: Direction }
  | { type: 'caption'; heard?: string; said?: string; dir?: Direction }
  | { type: 'reconnecting'; attempt: number; reason: string; dir?: Direction }
  | { type: 'reconnected'; ms: number; reason: string; resumed: boolean; dir?: Direction }
  | { type: 'voice-changed'; voice: string; ms: number; dir?: Direction }
  /** Something went wrong but translation goes on. */
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string; code?: ErrorCode | null }
  | { type: 'closed'; reason: string };

// bridge ⇄ page script
export type ToPage =
  | { type: 'translating'; on: boolean }
  | { type: 'audio'; data: string; sentAt: number; turnId: number | null };
export type FromPage =
  | { type: 'mic-hooked'; count: number }
  | ({ type: 'playback' } & PlaybackStats)
  | { type: 'played'; turnId: number; start: number; end: number };
