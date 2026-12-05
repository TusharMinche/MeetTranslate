/**
 * Settings that are easy to change by hand. The popup can override the
 * target language and voice; the full picker arrives in step 3.
 *
 * BCP-47 code of the language the OTHER person should hear, e.g. "en", "hi",
 * "mr". The model detects the language I speak, so only the target is needed.
 */
export const DEFAULT_TARGET_LANGUAGE = 'en';

/**
 * Output voice. '' = "instant voice replication": the model imitates the
 * speaker's voice on the fly (can drift after pauses). Otherwise a preset
 * voice id from GET /v1beta/voices?type=prebuilt, e.g. 'en-in-assistant-4'.
 * One voice for the whole session.
 */
export const DEFAULT_VOICE = 'achird'; // male, friendly, speaks every target language

/**
 * Professional presets offered in the popup (any id from the voices API
 * works). "My own voice" (replication, id '') is the popup's switch.
 */
export const VOICE_CHOICES: { id: string; label: string }[] = [
  { id: 'achird', label: 'Achird · male · friendly (all languages)' },
  { id: 'en-in-assistant-4', label: 'Indian English · male · approachable' },
  { id: 'en-in-assistant-10', label: 'Indian English · male · calm' },
  { id: 'en-in-assistant-8', label: 'Indian English · female · crisp' },
  { id: 'en-in-assistant-3', label: 'Indian English · female · warm' },
  { id: 'kore', label: 'Kore · female · firm (multilingual)' },
];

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
