// Runtime: connects the pure pieces (normalizer, state machine, views) to the bridge, the network and
// the clock. It holds no screen logic of its own. Everything with a decision in it lives in machine.ts.

import { OsEventTypeList } from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk';
import type { ApiClient, ApiResult } from './api.ts';
import { initialNormalizerState, normalizeInput } from './input.ts';
import type { NormalizerState } from './input.ts';
import { initialState, pollPlan, resumeItemId, step } from './machine.ts';
import type { Action, AppState, Effect, PollTarget } from './machine.ts';
import type { Mic } from './mic.ts';
import { MIN_PCM_BYTES } from './recording.ts';
import { createRenderer } from './render.ts';
import type { RenderBridge } from './render.ts';
import type { SessionStore } from './storage.ts';
import { buildView } from './view.ts';
import { buildWav, toBase64 } from './wav.ts';

export type RuntimeBridge = RenderBridge & Pick<EvenAppBridge, 'shutDownPageContainer'>;

/** Holds the device token for the API client. The token lives here and in bridge storage only. */
export interface TokenRef {
  value: string | null;
}

export interface RuntimeDeps {
  bridge: RuntimeBridge;
  api: ApiClient;
  store: SessionStore;
  mic: Mic;
  token: TokenRef;
  now: () => number;
  log: (message: string) => void;
  /** Override the bridge-draw watchdog in deterministic tests. */
  renderTimeoutMs?: number;
  /** Called synchronously on the first timed-out bridge draw, before requesting host exit. */
  onRenderStall?: () => void;
}

export interface Runtime {
  /** Loads the stored session, draws the first page and starts the app. */
  start(): Promise<void>;
  onEvent(event: EvenHubEvent): void;
  tick(): void;
  /** Runs one poll of the active screen. Resolves when the request and its follow-up are done. */
  pollOnce(): Promise<void>;
  /** Delay before the next poll, in milliseconds. */
  pollDelay(): number;
  state(): AppState;
  /** Resolves when no request and no draw is pending. */
  idle(): Promise<void>;
}

const POLL_MS = 2000;

export function createRuntime(deps: RuntimeDeps): Runtime {
  const { bridge, api, store, mic, token, now, log } = deps;
  const renderer = createRenderer(bridge, log, now, deps.renderTimeoutMs, deps.onRenderStall);
  let state = initialState();
  let normalizer: NormalizerState = initialNormalizerState;
  let pairing: { sessionId: string; pollSecret: string } | null = null;
  let savedResume: string | null = null;
  let pollInFlight = false;
  // False while the app is not in the foreground: nothing is polled or drawn, the microphone stays closed.
  let foreground = true;
  let exitRequested = false;
  const pending = new Set<Promise<unknown>>();

  function track(work: Promise<unknown>): void {
    const done = work.catch(() => undefined).finally(() => pending.delete(done));
    pending.add(done);
  }

  function render(): void {
    track(renderer.show(buildView(state), state.rev));
  }

  function dispatch(action: Action): void {
    const before = state;
    const result = step(state, action);
    state = result.state;

    if (state.screen.kind !== before.screen.kind || state.rev !== before.rev) {
      const page = 'page' in state.screen ? ` page=${state.screen.page}` : '';
      log(`screen ${state.screen.kind}${page} rev=${state.rev}`);
    }
    for (const effect of result.effects) run(effect);
    if (foreground) render();

    const resume = resumeItemId(state);
    if (resume !== savedResume) {
      savedResume = resume;
      track(store.saveResume(resume));
    }
  }

  // -------------------------------------------------------------------------
  // Effects
  // -------------------------------------------------------------------------

  async function fetchTarget(target: PollTarget): Promise<void> {
    if (target.kind === 'pairing') return pollPairing(target.sessionId);
    let result: ApiResult<unknown>;
    switch (target.kind) {
      case 'inbox':
        result = await api.inbox(target.version);
        break;
      case 'item':
        result = await api.item(target.id, target.version);
        break;
      case 'proposal':
        result = await api.proposal(target.id, target.version);
        break;
      case 'receipt':
        result = await api.receipt(target.id, target.version);
        break;
    }
    dispatch({ type: 'fetched', target, result, at: now() });
  }

  async function pollPairing(sessionId: string): Promise<void> {
    if (pairing === null || pairing.sessionId !== sessionId) return;
    const result = await api.pollPairing(sessionId, pairing.pollSecret);
    if (!result.ok) {
      if (result.status === 404 || result.code === 'PAIRING_NOT_FOUND') dispatch({ type: 'pairing_ended', reason: 'lost' });
      if (result.code === 'PAIRING_EXPIRED') dispatch({ type: 'pairing_ended', reason: 'expired' });
      return;
    }
    if (result.notModified) return;
    const { status, token: issued, tokenExpiresAt } = result.data;
    if (status === 'READY' && typeof issued === 'string' && issued !== '') {
      token.value = issued;
      pairing = null;
      await store.save(issued, tokenExpiresAt);
      dispatch({ type: 'paired', at: now() });
    } else if (status === 'READY' || status === 'CLAIMED') {
      // The token was handed out once already and did not arrive: this code cannot be used again.
      dispatch({ type: 'pairing_ended', reason: 'lost' });
    } else if (status === 'EXPIRED') {
      dispatch({ type: 'pairing_ended', reason: 'expired' });
    }
  }

  async function createPairing(): Promise<void> {
    const result = await api.createPairingSession({ deviceLabel: 'G2' });
    if (!result.ok || result.notModified) {
      dispatch({ type: 'pairing_created', at: now(), result: { ok: false } });
      return;
    }
    const { sessionId, code, pollSecret, expiresAt, pollIntervalMs } = result.data;
    pairing = { sessionId, pollSecret };
    const expiresAtMs = Date.parse(expiresAt);
    dispatch({
      type: 'pairing_created',
      at: now(),
      result: {
        ok: true,
        sessionId,
        code,
        expiresAtMs: Number.isNaN(expiresAtMs) ? now() + 300_000 : expiresAtMs,
        pollMs: Math.min(5000, Math.max(1000, pollIntervalMs || POLL_MS)),
      },
    });
  }

  async function finishRecording(seq: number, itemId: string): Promise<void> {
    const pcm = await mic.stop();
    if (pcm.byteLength < MIN_PCM_BYTES) {
      pcm.fill(0);
      dispatch({ type: 'audio_done', seq, result: { ok: false, status: 0, code: 'TOO_SHORT', message: 'recording too short' } });
      return;
    }
    const wav = buildWav(pcm);
    pcm.fill(0);
    log(`voice upload ${wav.byteLength} bytes`);
    const audioBase64 = toBase64(wav);
    wav.fill(0);
    const result = await api.createAudioTurn({ itemId, mimeType: 'audio/wav', audioBase64 });
    dispatch({ type: 'audio_done', seq, result });
  }

  function run(effect: Effect): void {
    switch (effect.type) {
      case 'fetch':
        track(fetchTarget(effect.target));
        break;
      case 'create_pairing':
        track(createPairing());
        break;
      case 'clear_token':
        token.value = null;
        pairing = null;
        track(store.clear());
        break;
      case 'turn':
        log('effect turn');
        track(api.createTurn(effect.request).then((result) => dispatch({ type: 'turn_done', seq: effect.seq, result })));
        break;
      case 'confirm':
        // Identifiers and the nonce only. The server decides what runs.
        log('effect confirm');
        track(api.confirm(effect.proposalId, effect.body).then((result) => dispatch({ type: 'confirm_done', seq: effect.seq, result })));
        break;
      case 'cancel_proposal':
        log('effect cancel_proposal');
        track(api.cancel(effect.proposalId));
        break;
      case 'start_recording':
        log('effect start_recording');
        track(
          mic.start().then((opened) => {
            if (!opened) dispatch({ type: 'mic_failed' });
          }),
        );
        break;
      case 'finish_recording':
        log('effect finish_recording');
        track(finishRecording(effect.seq, effect.itemId));
        break;
      case 'cancel_recording':
        log('effect cancel_recording');
        track(mic.cancel());
        break;
      case 'shutdown':
        log('effect shutdown');
        track(mic.cancel().then(() => bridge.shutDownPageContainer(1)));
        break;
    }
  }

  async function pollOnce(): Promise<void> {
    if (pollInFlight || !foreground) return;
    const plan = pollPlan(state);
    if (plan === null) return;
    pollInFlight = true;
    try {
      await fetchTarget(plan);
    } finally {
      pollInFlight = false;
    }
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  return {
    async start() {
      const session = await store.load();
      token.value = session?.token ?? null;
      const resume = await store.loadResume();
      savedResume = resume;
      await renderer.show(buildView(state), state.rev);
      // A refused startup page is drawn again on the next render and on every tick. The app starts either
      // way, and input is accepted only once a page is on the glasses.
      if (renderer.expected().capture === null) log('startup page was not created');
      dispatch({ type: 'boot', paired: token.value !== null, resumeItemId: resume, at: now() });
      log('app ready');
    },

    onEvent(event) {
      if (event.audioEvent) {
        if (mic.push(event.audioEvent)) dispatch({ type: 'recording_limit' });
        return;
      }
      // The host may report a lifecycle change in any envelope.
      const type = event.sysEvent?.eventType ?? event.textEvent?.eventType ?? event.listEvent?.eventType;
      if (type === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
        foreground = true;
        render();
        track(pollOnce());
        return;
      }
      if (
        type === OsEventTypeList.FOREGROUND_EXIT_EVENT ||
        type === OsEventTypeList.ABNORMAL_EXIT_EVENT ||
        type === OsEventTypeList.SYSTEM_EXIT_EVENT
      ) {
        if (type === OsEventTypeList.FOREGROUND_EXIT_EVENT) foreground = false;
        dispatch({ type: 'foreground_exit' });
        return;
      }
      const result = normalizeInput(event, renderer.expected(), normalizer, now());
      normalizer = result.state;
      if (result.intent === null) {
        if (result.ignored !== undefined && result.ignored !== 'no input envelope') log(`input ignored: ${result.ignored}`);
        return;
      }
      log(`input ${result.intent.kind} via ${result.via ?? 'unknown'} view=${result.intent.viewRevision} state=${state.rev}`);
      dispatch({ type: 'input', intent: result.intent });
    },

    tick() {
      if (!foreground) return;
      dispatch({ type: 'tick', at: now() });
      if (renderer.stalled()) {
        if (!exitRequested) {
          exitRequested = true;
          log('render stalled; requesting host exit');
          track(bridge.shutDownPageContainer(1));
        }
        return;
      }
      if (renderer.failed()) track(renderer.retry());
    },

    pollOnce,

    pollDelay() {
      const { screen } = state;
      return screen.kind === 'pairing' ? screen.pollMs : POLL_MS;
    },

    state: () => state,

    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
