/**
 * Step 1 settings. The language picker arrives in step 3; until then change
 * the default here (or type another code in the popup).
 *
 * BCP-47 code of the language the OTHER person should hear, e.g. "en", "hi",
 * "mr". The model detects the language I speak, so only the target is needed.
 */
export const DEFAULT_TARGET_LANGUAGE = 'en';

export const MODEL = 'gemini-4-live-translate';

/** Model I/O formats (see BRIEF.md "API facts"). */
export const INPUT_SAMPLE_RATE = 16_000;
export const OUTPUT_SAMPLE_RATE = 24_000;
