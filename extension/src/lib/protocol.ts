/**
 * Messages between the extension's pieces.
 *
 *   popup ──tabs.sendMessage──► bridge (isolated content script)
 *   bridge ──runtime.sendMessage──► background (creates the offscreen doc)
 *   bridge ◄══ Port "outgoing" ══► offscreen (mic → Gemini → audio)
 *   bridge ◄──window.postMessage──► page script (MAIN world, owns Meet's mic)
 */

import type { VoiceEngine } from './config';
import type { Turn } from './turn-tracker';

export const PORT_OUTGOING = 'outgoing';
/** Tag on window.postMessage traffic so we ignore Meet's own messages. */
export const PAGE_TAG = '__meetTranslate';

// popup → bridge
export type PopupRequest =
  | { type: 'status' }
  | { type: 'start'; target: string; engine: VoiceEngine; voice: string; chunkMs?: number; instruction?: string }
  | { type: 'stop' }
  /** Change the voice mid-call (same engine). */
  | { type: 'set-voice'; voice: string };

export interface BridgeState {
  status: 'idle' | 'starting' | 'translating' | 'reconnecting' | 'error';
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

/** Conversation log, kept in chrome.storage.local under LOG_KEY. */
export const LOG_KEY = 'conversationLog';
export type LogEntry =
  | { kind: 'session'; at: number; target: string; engine?: VoiceEngine; voice: string }
  | ({ kind: 'turn' } & Turn)
  | { kind: 'event'; at: number; text: string };

// bridge ⇄ offscreen over the port
export type ToOffscreen =
  | { type: 'start'; target: string; engine: VoiceEngine; voice: string; chunkMs?: number; instruction?: string }
  /** Audible translation played into Meet from `start` to `end` (wall ms). */
  | { type: 'played'; turnId: number; start: number; end: number }
  /** Finish the open turn, send it, then disconnect. */
  | { type: 'stop' }
  | { type: 'set-voice'; voice: string };
export type FromOffscreen =
  | { type: 'ready' }
  /** base64 PCM16 @ 24 kHz; sentAt = Date.now(); turnId = owning turn, null if silent. */
  | { type: 'audio'; data: string; sentAt: number; turnId: number | null }
  | { type: 'turn'; turn: Turn }
  | { type: 'caption'; heard?: string; said?: string }
  | { type: 'reconnecting'; attempt: number; reason: string }
  | { type: 'reconnected'; ms: number; reason: string; resumed: boolean }
  | { type: 'voice-changed'; voice: string; ms: number }
  /** Something went wrong but translation goes on. */
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string; code?: 'mic-permission' }
  | { type: 'closed'; reason: string };

// bridge ⇄ page script
export type ToPage =
  | { type: 'translating'; on: boolean }
  | { type: 'audio'; data: string; sentAt: number; turnId: number | null };
export type FromPage =
  | { type: 'mic-hooked'; count: number }
  | ({ type: 'playback' } & PlaybackStats)
  | { type: 'played'; turnId: number; start: number; end: number };
