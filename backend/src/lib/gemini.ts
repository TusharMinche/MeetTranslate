import { GoogleGenAI, Modality } from '@google/genai';
import { env } from './env';

export const MODEL = 'gemini-4-live-translate';
/** Connections one token allows: the first plus reconnects (Gemini ends each connection after ~10 min). */
const USES = 10;

/**
 * Mints a short-lived Gemini token for one translation direction.
 *
 * Everything in `config` is locked (`lockAdditionalFields: []`): a client
 * holding the token can't switch model, language or voice, or turn it into a
 * general chat session. Fields left out stay free, e.g. the resumption handle
 * and an optional glossary instruction.
 *
 * Measured (spikes/token-spike.mjs, Dec 2026): resuming a session DOES count
 * as a use, despite the docs, so a single-use token can't reconnect. Hence a
 * few uses per token, and the token expires with its lease.
 */
export async function mintToken(target: string, voice: string, until: Date) {
  const ai = new GoogleGenAI({ apiKey: env.geminiKey(), httpOptions: { apiVersion: 'v1beta' } });
  const token = await ai.authTokens.create({
    config: {
      uses: USES,
      newSessionExpireTime: until.toISOString(),
      expireTime: until.toISOString(),
      liveConnectConstraints: {
        model: MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          translationConfig: { targetLanguageCode: target, echoTargetLanguage: false },
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: {},
        },
      },
      lockAdditionalFields: [],
    },
  });
  if (!token.name) throw new Error('Gemini returned no token');
  return token.name;
}
