// Microphone control for push-to-talk. The glasses microphone only, and only between a long press and
// its release. Audio stays in memory and is never logged.

import { AudioInputSource } from '@evenrealities/even_hub_sdk';
import type { AudioEventPayload, EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { PcmBuffer } from './recording.ts';

export type MicBridge = Pick<EvenAppBridge, 'audioControl'>;

export interface Mic {
  /** Opens the glasses microphone. False when the bridge refused. */
  start(): Promise<boolean>;
  /** Feeds one audio frame. Returns true when the buffer just reached the hard byte limit. */
  push(event: AudioEventPayload): boolean;
  /** Closes the microphone and returns the PCM that was captured. The buffer is emptied. */
  stop(): Promise<Uint8Array>;
  /** Closes the microphone and discards the audio. Safe to call at any time. */
  cancel(): Promise<void>;
  readonly open: boolean;
}

export function createMic(bridge: MicBridge): Mic {
  const buffer = new PcmBuffer();
  let wanted = false;
  let isOpen = false;
  let capped = false;

  async function close(): Promise<void> {
    wanted = false;
    if (!isOpen) return;
    isOpen = false;
    try {
      await bridge.audioControl(false);
    } catch {
      /* the microphone is closed from our side either way */
    }
  }

  return {
    get open() {
      return isOpen;
    },

    async start() {
      buffer.clear();
      capped = false;
      wanted = true;
      let opened = false;
      try {
        opened = await bridge.audioControl(true, AudioInputSource.Glasses);
      } catch {
        opened = false;
      }
      if (!wanted) {
        // The gesture ended before the microphone answered: close it again at once.
        if (opened) {
          try {
            await bridge.audioControl(false);
          } catch {
            /* ignore */
          }
        }
        return false;
      }
      isOpen = opened;
      if (!opened) wanted = false;
      return opened;
    },

    push(event) {
      if (!isOpen || capped) return false;
      if (event.source !== undefined && event.source !== AudioInputSource.Glasses) return false;
      const pcm = event.audioPcm;
      if (!(pcm instanceof Uint8Array)) return false;
      buffer.push(pcm);
      if (buffer.full) {
        capped = true;
        return true;
      }
      return false;
    },

    async stop() {
      await close();
      const pcm = buffer.take();
      buffer.clear();
      return pcm;
    },

    async cancel() {
      await close();
      buffer.clear();
    },
  };
}
