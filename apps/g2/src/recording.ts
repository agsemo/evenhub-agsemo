// Push-to-talk recording limits and the PCM buffer. No bridge access, no logging of audio.

import { BYTES_PER_SECOND } from './wav.ts';

/** The recording ends by itself here and is sent. */
export const SOFT_LIMIT_MS = 12_000;
/** Nothing is kept after this, whatever the soft limit did. */
export const HARD_LIMIT_MS = 15_000;
/** 15 seconds of 16 kHz mono 16-bit PCM. */
export const HARD_LIMIT_BYTES = 480_000;
/** A hold shorter than this has nothing worth sending. */
export const MIN_PCM_BYTES = Math.round(BYTES_PER_SECOND * 0.4);

export type LimitState = 'none' | 'soft' | 'hard';

/** Which limit a recording has reached, from wall-clock time and from the bytes actually received. */
export function limitReached(elapsedMs: number, pcmBytes: number): LimitState {
  if (elapsedMs >= HARD_LIMIT_MS || pcmBytes >= HARD_LIMIT_BYTES) return 'hard';
  if (elapsedMs >= SOFT_LIMIT_MS) return 'soft';
  return 'none';
}

/** `● REC 0:04` */
export function recIndicator(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  return `● REC ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Collects PCM frames up to the hard byte limit and nothing beyond it. */
export class PcmBuffer {
  private chunks: Uint8Array[] = [];
  private total = 0;

  get bytes(): number {
    return this.total;
  }

  get full(): boolean {
    return this.total >= HARD_LIMIT_BYTES;
  }

  /** Copies as much of the frame as still fits and returns how many bytes were kept. */
  push(frame: Uint8Array): number {
    const room = HARD_LIMIT_BYTES - this.total;
    if (room <= 0 || frame.byteLength === 0) return 0;
    const kept = frame.byteLength <= room ? frame : frame.subarray(0, room);
    this.chunks.push(new Uint8Array(kept));
    this.total += kept.byteLength;
    return kept.byteLength;
  }

  /** The collected PCM as one array. */
  take(): Uint8Array {
    const out = new Uint8Array(this.total);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  /** Overwrites and forgets the audio. */
  clear(): void {
    for (const chunk of this.chunks) chunk.fill(0);
    this.chunks = [];
    this.total = 0;
  }
}
