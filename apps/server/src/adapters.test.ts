import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeAnthropic, FAKE_ANTHROPIC_KEY } from '../../../src/adapters/anthropic/fake-server.ts';
import { startFakeOpenRouter, FAKE_OPENROUTER_KEY } from '../../../src/adapters/openrouter/fake-server.ts';
import { startFakeStt, FAKE_STT_KEY } from '../../../src/adapters/whisper/fake-server.ts';
import type { PlannerInput } from '../../../src/agsemo/core/ports.ts';
import { buildAdapters, disabledAdapters } from './adapters.ts';
import { loadConfig } from './config.ts';
import { wavBase64 } from './services/work-flow.testkit.ts';

const INPUT: PlannerInput = {
  evidence: [{ ref: 'ev_1', authorLabel: 'author', text: 'Please send the demo by Friday', at: '2026-11-24T09:00:00.000Z' }],
  targets: [{ targetRef: 'tgt_1', label: 'Team chat' }],
  notionTasks: [],
  userIntent: '',
  now: '2026-11-24T10:00:00.000Z',
  timezone: 'UTC',
};

function draft(): string {
  return JSON.stringify({
    replyText: 'Will do.',
    taskName: 'Send the demo',
    dueCandidate: null,
    duePhrase: 'by Friday',
    targetRef: 'tgt_1',
    ambiguityFlags: [],
    evidenceRefs: ['ev_1'],
    claims: [{ text: 'A demo is requested', evidenceRef: 'ev_1', assumption: false }],
    needsClarification: false,
  });
}

test('#24 without provider settings the planner and the transcriber stay disabled', async () => {
  const adapters = buildAdapters(loadConfig({}));
  assert.deepEqual(await adapters.planner.plan(INPUT), { ok: false, errorCode: 'ADAPTER_NOT_CONFIGURED' });
  assert.deepEqual(await adapters.transcriber.transcribe({ audio: new Uint8Array(), mimeType: 'audio/wav' }), { ok: false, errorCode: 'ADAPTER_NOT_CONFIGURED' });
  assert.deepEqual(Object.keys(disabledAdapters()).sort(), Object.keys(adapters).sort());
});

test('#25 PLANNER_PROVIDER=anthropic builds the Claude planner with the default model and the configured base URL', async () => {
  const claude = await startFakeAnthropic({ apiKey: FAKE_ANTHROPIC_KEY });
  try {
    claude.behaviors.push({ kind: 'text', text: draft() });
    const adapters = buildAdapters(loadConfig({ PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: FAKE_ANTHROPIC_KEY, PLANNER_API_BASE_URL: claude.baseUrl }));
    const result = await adapters.planner.plan(INPUT);
    assert.equal(result.ok, true);
    assert.equal(claude.calls[0]!.body!.model, 'claude-opus-5-5');
    assert.equal(claude.calls[0]!.authorized, true);
    assert.equal(result.ok && result.trace?.model, 'claude-opus-5-5');
  } finally {
    await claude.close();
  }
});

test('#25 PLANNER_MODEL overrides the default and the backup answers when the primary is down', async () => {
  const claude = await startFakeAnthropic({ apiKey: FAKE_ANTHROPIC_KEY });
  const router = await startFakeOpenRouter({ apiKey: FAKE_OPENROUTER_KEY });
  try {
    const config = loadConfig({
      PLANNER_PROVIDER: 'anthropic',
      PLANNER_API_KEY: FAKE_ANTHROPIC_KEY,
      PLANNER_API_BASE_URL: claude.baseUrl,
      PLANNER_MODEL: 'claude-override-model',
      PLANNER_BACKUP_PROVIDER: 'openrouter',
      PLANNER_BACKUP_API_KEY: FAKE_OPENROUTER_KEY,
      PLANNER_BACKUP_API_BASE_URL: router.baseUrl,
      PLANNER_BACKUP_MODEL: 'vendor/backup-model',
    });
    const adapters = buildAdapters(config);
    claude.fallback = { kind: 'status', status: 529, headers: { 'retry-after-ms': '10' } };
    router.behaviors.push({ kind: 'text', text: draft() });
    const result = await adapters.planner.plan(INPUT);
    assert.equal(result.ok, true);
    assert.equal(claude.calls[0]!.body!.model, 'claude-override-model');
    assert.equal(router.calls[0]!.body!.model, 'vendor/backup-model');
    assert.equal(result.ok && result.trace?.provider, 'openrouter');
  } finally {
    await claude.close();
    await router.close();
  }
});

test('#25 PLANNER_PROVIDER=openrouter uses OpenRouter as the primary', async () => {
  const router = await startFakeOpenRouter({ apiKey: FAKE_OPENROUTER_KEY });
  try {
    router.behaviors.push({ kind: 'text', text: draft() });
    const adapters = buildAdapters(
      loadConfig({ PLANNER_PROVIDER: 'openrouter', PLANNER_API_KEY: FAKE_OPENROUTER_KEY, PLANNER_API_BASE_URL: router.baseUrl, PLANNER_MODEL: 'vendor/model' }),
    );
    const result = await adapters.planner.plan(INPUT);
    assert.equal(result.ok && result.trace?.provider, 'openrouter');
  } finally {
    await router.close();
  }
});

test('#26 STT_MODEL builds the Whisper transcriber against the configured server', async () => {
  const stt = await startFakeStt({ apiKey: FAKE_STT_KEY, text: 'hello there' });
  try {
    const adapters = buildAdapters(loadConfig({ STT_MODEL: 'fake-transcribe', STT_API_KEY: FAKE_STT_KEY, STT_API_BASE_URL: stt.baseUrl }));
    const result = await adapters.transcriber.transcribe({ audio: Buffer.from(wavBase64(32_000), 'base64'), mimeType: 'audio/wav' });
    assert.deepEqual(result, { ok: true, text: 'hello there' });
    assert.equal(stt.calls[0]!.fields.model, 'fake-transcribe');
  } finally {
    await stt.close();
  }
});

test('#24 an adapter given by the caller wins over the configured one', async () => {
  const claude = await startFakeAnthropic();
  try {
    const config = loadConfig({ PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: FAKE_ANTHROPIC_KEY, PLANNER_API_BASE_URL: claude.baseUrl, STT_MODEL: 'm', STT_API_KEY: FAKE_STT_KEY });
    const adapters = buildAdapters(config, {
      planner: { plan: async () => ({ ok: false, errorCode: 'X' }) },
      transcriber: { transcribe: async () => ({ ok: false, errorCode: 'Y' }) },
    });
    assert.deepEqual(await adapters.planner.plan(INPUT), { ok: false, errorCode: 'X' });
    assert.deepEqual(await adapters.transcriber.transcribe({ audio: new Uint8Array(), mimeType: 'audio/wav' }), { ok: false, errorCode: 'Y' });
    assert.equal(claude.calls.length, 0);
  } finally {
    await claude.close();
  }
});
