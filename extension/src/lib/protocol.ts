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
  | { type: 'start'; target: string }
  | { type: 'stop' };

export interface BridgeState {
  status: 'idle' | 'starting' | 'translating' | 'error';
  target: string | null;
  /** How many Meet mic streams the page script has replaced so far. */
  micHooks: number;
  lags: number[];
  error: string | null;
  errorCode: 'mic-permission' | null;
  lastCaption: { heard: string; said: string };
}

// bridge → background
export type BackgroundRequest = { type: 'ensure-offscreen' };

// bridge ⇄ offscreen over the port
export type ToOffscreen = { type: 'start'; target: string };
export type FromOffscreen =
  | { type: 'ready' }
  | { type: 'audio'; data: string } // base64 PCM16 @ 24 kHz
  | { type: 'lag'; ms: number }
  | { type: 'caption'; heard?: string; said?: string }
  | { type: 'error'; message: string; code?: 'mic-permission' }
  | { type: 'closed'; reason: string };

// bridge ⇄ page script
export type ToPage =
  | { type: 'translating'; on: boolean }
  | { type: 'audio'; data: string };
export type FromPage = { type: 'mic-hooked'; count: number };
