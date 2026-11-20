import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AudioEvent, AudioInputSource } from '@evenrealities/even_hub_sdk';
import { createMic } from './mic.ts';
import type { MicBridge } from './mic.ts';

function frame(source: AudioInputSource = AudioInputSource.Glasses, bytes = 3_200): AudioEvent {
  return new AudioEvent({ audioPcm: new Uint8Array(bytes).fill(5), source });
}

/** A bridge whose microphone answers only when the test lets it. */
function gatedBridge() {
  const calls: string[] = [];
  const pending: Array<(value: boolean) => void> = [];
  const bridge: MicBridge = {
    audioControl: (isOpen: boolean, source?: string) => {
      calls.push(isOpen ? `on:${source ?? ''}` : 'off');
      if (!isOpen) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => pending.push(resolve));
    },
  };
  return { bridge, calls, answer: (value = true) => pending.shift()!(value) };
}

function openBridge() {
  const calls: string[] = [];
  const bridge: MicBridge = {
    audioControl: async (isOpen: boolean, source?: string) => {
      calls.push(isOpen ? `on:${source ?? ''}` : 'off');
      return true;
    },
  };
  return { bridge, calls };
}

test('the microphone is opened on the glasses source and only glasses frames are kept', async () => {
  const { bridge, calls } = openBridge();
  const mic = createMic(bridge);
  assert.equal(await mic.start(), true);
  assert.deepEqual(calls, [`on:${AudioInputSource.Glasses}`]);

  mic.push(frame(AudioInputSource.Phone));
  mic.push(frame(AudioInputSource.Glasses, 6_400));
  const pcm = await mic.stop();
  assert.equal(pcm.byteLength, 6_400, 'the phone frame was not collected');
});

test('frames that arrive while the microphone is closed are dropped', async () => {
  const { bridge } = openBridge();
  const mic = createMic(bridge);
  assert.equal(mic.push(frame()), false, 'never opened');
  await mic.start();
  mic.push(frame());
  await mic.stop();
  assert.equal(mic.open, false);
  mic.push(frame());
  await mic.start();
  assert.equal((await mic.stop()).byteLength, 0, 'a frame after stop did not reach the next recording');
});

test('a release before the microphone answers closes it again and ends closed', async () => {
  const { bridge, calls, answer } = gatedBridge();
  const mic = createMic(bridge);
  const started = mic.start();
  const stopped = mic.stop();
  answer(true);
  assert.equal(await started, false, 'the gesture was over before the microphone opened');
  await stopped;
  assert.equal(mic.open, false);
  assert.deepEqual(calls, [`on:${AudioInputSource.Glasses}`, 'off']);
  assert.equal(mic.push(frame()), false, 'nothing is collected after that');
  assert.equal((await mic.stop()).byteLength, 0);
});

test('a cancel before the microphone answers also ends closed', async () => {
  const { bridge, calls, answer } = gatedBridge();
  const mic = createMic(bridge);
  const started = mic.start();
  await mic.cancel();
  answer(true);
  assert.equal(await started, false);
  assert.equal(mic.open, false);
  assert.equal(calls.at(-1), 'off');
});

test('a refused microphone is reported and stays closed', async () => {
  const { bridge, answer } = gatedBridge();
  const mic = createMic(bridge);
  const started = mic.start();
  answer(false);
  assert.equal(await started, false);
  assert.equal(mic.open, false);
  assert.equal(mic.push(frame()), false);
});

test('the buffer stops at the hard limit and says so once', async () => {
  const { bridge } = openBridge();
  const mic = createMic(bridge);
  await mic.start();
  let reached = 0;
  for (let i = 0; i < 200; i += 1) if (mic.push(frame(AudioInputSource.Glasses, 4_800))) reached += 1;
  assert.equal(reached, 1);
  assert.ok((await mic.stop()).byteLength <= 480_000);
});
