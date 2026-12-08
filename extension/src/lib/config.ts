/**
 * Settings that are easy to change by hand. The popup can override the
 * target language and voice; the full picker arrives in step 3.
 *
 * BCP-47 code of the language the OTHER person should hear, e.g. "en", "hi",
 * "mr". The model detects the language I speak, so only the target is needed.
 */
export const DEFAULT_TARGET_LANGUAGE = 'en';

/** My language: what the others' speech is translated into (incoming). */
export const DEFAULT_MY_LANGUAGE = 'mr';

/**
 * Volume of the others' original voice while their translation speaks
 * (0..1). Low enough to follow the translation, high enough to still hear
 * tone and who's talking. Back to full between sentences.
 */
export const INCOMING_DUCK = 0.2;

/**
 * Who speaks the translation into Meet.
 *  - gemini:     the translate model's own voice (one connection, free tier)
 *  - elevenlabs: Gemini's translated text, read aloud by ElevenLabs (paid)
 *  - sarvam:     Gemini's translated text, read aloud by Sarvam Bulbul (paid,
 *                Indian voices, speaks Marathi)
 * The two paid engines exist to compare voice quality and delay against the
 * free one; they add one extra network hop.
 */
export type VoiceEngine = 'gemini' | 'elevenlabs' | 'sarvam';
export const DEFAULT_ENGINE: VoiceEngine = 'gemini';

export const ENGINES: { id: VoiceEngine; label: string; note: string }[] = [
  { id: 'gemini', label: 'Gemini', note: 'Free · built into the translator' },
  { id: 'elevenlabs', label: 'ElevenLabs', note: 'Paid · Flash v2.5 · no Marathi' },
  { id: 'sarvam', label: 'Sarvam', note: 'Paid · Bulbul v3 · Indian voices' },
];

/**
 * Voices per engine, first one is the default. Gemini ids come from
 * GET /v1beta/voices?type=prebuilt; ElevenLabs ids are its premade voices
 * (usable on the free plan); Sarvam names are Bulbul v3 speakers.
 */
export const VOICES: Record<VoiceEngine, { id: string; label: string }[]> = {
  gemini: [
    { id: 'achird', label: 'Achird · male · friendly' },
    { id: 'en-in-assistant-4', label: 'Indian English · male · approachable' },
    { id: 'en-in-assistant-10', label: 'Indian English · male · calm' },
    { id: 'en-in-assistant-8', label: 'Indian English · female · crisp' },
    { id: 'en-in-assistant-3', label: 'Indian English · female · warm' },
    { id: 'kore', label: 'Kore · female · firm' },
  ],
  elevenlabs: [
    { id: 'pNInz6obpgDQGcFmaJgB', label: 'Adam · male · deep' },
    { id: 'nPczCjzI2devNBz1zQrb', label: 'Brian · male · warm' },
    { id: 'onwK4e9ZLuTAKqWW03F9', label: 'Daniel · male · British' },
    { id: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel · female · calm' },
  ],
  sarvam: [
    { id: 'shubh', label: 'Shubh · male' },
    { id: 'aditya', label: 'Aditya' },
    { id: 'rahul', label: 'Rahul' },
    { id: 'priya', label: 'Priya' },
    { id: 'ritu', label: 'Ritu' },
  ],
};

export const defaultVoice = (engine: VoiceEngine) => VOICES[engine][0]!.id;
/** Kept for callers that only know about Gemini. */
export const DEFAULT_VOICE = defaultVoice('gemini');

/**
 * Mic chunk length sent to the model. The translate docs recommend 100 ms;
 * the general Live API docs say 20-40 ms. Smaller chunks can only shave the
 * time a word waits to be sent (≤ one chunk).
 */
export const CHUNK_MS = 100;

export const MODEL = 'gemini-4-live-translate';

/** Model I/O formats (see BRIEF.md "API facts"). */
export const INPUT_SAMPLE_RATE = 16_000;
export const OUTPUT_SAMPLE_RATE = 24_000;
