import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk';
import { createApi } from './api.ts';
import { apiOrigin } from './config.ts';
import { API_BASE } from './env.ts';
import { createMic } from './mic.ts';
import { createRuntime } from './runtime.ts';
import type { TokenRef } from './runtime.ts';
import { showRenderRecovery } from './render-recovery.ts';
import { createSessionStore } from './storage.ts';

function log(message: string): void {
  console.log(`[agsemo] ${message}`);
}

const bridge = await waitForEvenAppBridge();
const token: TokenRef = { value: null };
const api = createApi({
  base: API_BASE,
  fetch: (input, init) => globalThis.fetch(input, init),
  getToken: () => token.value,
});

const runtime = createRuntime({
  bridge,
  api,
  store: createSessionStore(bridge, () => Date.now()),
  mic: createMic(bridge),
  token,
  now: () => Date.now(),
  log,
  onRenderStall: showRenderRecovery,
});

log(`api origin ${apiOrigin(API_BASE)}`);
bridge.onEvenHubEvent((event) => {
  try {
    runtime.onEvent(event);
  } catch (error) {
    log(`event handler failed: ${error instanceof Error ? error.name : 'error'}`);
  }
});
await runtime.start();

setInterval(() => {
  try {
    runtime.tick();
  } catch (error) {
    log(`tick failed: ${error instanceof Error ? error.name : 'error'}`);
  }
}, 250);
for (;;) {
  await new Promise((resolve) => setTimeout(resolve, runtime.pollDelay()));
  try {
    await runtime.pollOnce();
  } catch (error) {
    log(`poll failed: ${error instanceof Error ? error.name : 'error'}`);
  }
}
