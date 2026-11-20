/** 15 seconds of 16 kHz mono 16-bit PCM. */
export const MAX_PCM_BYTES = 480_000;
/** Room for a canonical 44-byte header plus a few small chunks such as LIST. */
export const MAX_WAV_HEADER_BYTES = 1024;
export const MAX_WAV_BYTES = MAX_PCM_BYTES + MAX_WAV_HEADER_BYTES;
/** Longest base64 text that can decode to a file of at most MAX_WAV_BYTES. */
export const MAX_AUDIO_BASE64_CHARS = Math.ceil(MAX_WAV_BYTES / 3) * 4;

export type WavCheck =
  | { ok: true; pcmBytes: number }
  | { ok: false; reason: 'NOT_WAV' | 'UNSUPPORTED_FORMAT' | 'TOO_LONG' | 'EMPTY' };

function tag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/**
 * Looks only at the container: RIFF/WAVE, one `fmt ` chunk of 16 kHz mono 16-bit PCM and a `data` chunk
 * of at most MAX_PCM_BYTES. The samples are never decoded and never kept.
 */
export function inspectWav(bytes: Uint8Array): WavCheck {
  if (bytes.byteLength < 12 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') return { ok: false, reason: 'NOT_WAV' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let formatOk = false;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.byteLength) return { ok: false, reason: 'UNSUPPORTED_FORMAT' };
      const format = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const rate = view.getUint32(body + 4, true);
      const bits = view.getUint16(body + 14, true);
      formatOk = format === 1 && channels === 1 && rate === 16_000 && bits === 16;
      if (!formatOk) return { ok: false, reason: 'UNSUPPORTED_FORMAT' };
    } else if (id === 'data') {
      if (!formatOk) return { ok: false, reason: 'UNSUPPORTED_FORMAT' };
      // A streaming writer may leave the size at its maximum. Count what is actually there.
      const available = bytes.byteLength - body;
      const pcm = size === 0xffffffff || size > available ? available : size;
      if (pcm > MAX_PCM_BYTES) return { ok: false, reason: 'TOO_LONG' };
      return pcm === 0 ? { ok: false, reason: 'EMPTY' } : { ok: true, pcmBytes: pcm };
    }
    offset = body + size + (size % 2);
  }
  return { ok: false, reason: 'NOT_WAV' };
}
