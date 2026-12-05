/** Helpers for 16-bit little-endian PCM carried as base64 strings. */

export function int16ToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  // Chunked so String.fromCharCode doesn't hit the argument-count limit.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function base64ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    // Little-endian: low byte first. `<< 16 >> 16` sign-extends to int16.
    const v = ((bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) << 16) >> 16;
    out[i] = v / 0x8000;
  }
  return out;
}

/** Root-mean-square level of an int16 chunk, 0..1. */
export function rms(samples: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]! / 0x8000;
    sum += v * v;
  }
  return Math.sqrt(sum / Math.max(1, samples.length));
}

/** RMS level of a base64 PCM16 chunk, 0..1 (without allocating a float copy). */
export function rmsBase64(b64: string): number {
  const bin = atob(b64);
  const n = bin.length >> 1;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = (((bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) << 16) >> 16) / 0x8000;
    sum += v * v;
  }
  return Math.sqrt(sum / Math.max(1, n));
}
