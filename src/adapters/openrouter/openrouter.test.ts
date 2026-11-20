import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLANNER_ERROR } from '../../agsemo/core/ports.ts';
import type { DraftRequest } from '../../agsemo/core/ports.ts';
import { PLANNER_API_SCHEMA } from '../../agsemo/packs/work/planner-schema.ts';
import { startFakeOpenRouter, FAKE_OPENROUTER_KEY } from './fake-server.ts';
import { checkedOpenRouterBase, createOpenRouterDraftProvider } from './index.ts';

function request(overrides: Partial<DraftRequest> = {}): DraftRequest {
  return { system: 'stable system text', user: 'volatile user text', schema: PLANNER_API_SCHEMA, timeoutMs: 2000, ...overrides };
}

async function setup() {
  const fake = await startFakeOpenRouter({ apiKey: FAKE_OPENROUTER_KEY });
  const provider = createOpenRouterDraftProvider({ apiKey: FAKE_OPENROUTER_KEY, model: 'fake/planner-model', baseUrl: fake.baseUrl });
  return { fake, provider };
}

test('#25 the backup request is a strict json_schema chat completion that denies data collection', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'text', text: '{"ok":true}', model: 'fake/served-model' });
    const result = await provider.draft(request());
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.model, 'fake/served-model');
    assert.match(result.ok ? (result.requestId ?? '') : '', /^or_req_fake_/);
    const call = fake.calls[0]!;
    assert.equal(call.path, '/v1/chat/completions');
    assert.equal(call.authorized, true);
    const body = call.body!;
    assert.equal(body.model, 'fake/planner-model');
    assert.deepEqual(body.messages, [
      { role: 'system', content: 'stable system text' },
      { role: 'user', content: 'volatile user text' },
    ]);
    assert.deepEqual(body.response_format, {
      type: 'json_schema',
      json_schema: { name: 'planner_draft', strict: true, schema: PLANNER_API_SCHEMA },
    });
    assert.deepEqual(body.provider, { require_parameters: true, data_collection: 'deny' });
    for (const removed of ['temperature', 'top_p', 'tools', 'tool_choice']) assert.equal(removed in body, false);
  } finally {
    await fake.close();
  }
});

test('#25 OpenRouter statuses map to stable planner codes without retrying', async () => {
  const { fake, provider } = await setup();
  try {
    const expected: [number, string][] = [
      [401, PLANNER_ERROR.AUTH],
      [402, PLANNER_ERROR.AUTH],
      [403, PLANNER_ERROR.AUTH],
      [429, PLANNER_ERROR.RATE_LIMITED],
      [408, PLANNER_ERROR.TIMEOUT],
      [500, PLANNER_ERROR.UNAVAILABLE],
      [502, PLANNER_ERROR.UNAVAILABLE],
      [503, PLANNER_ERROR.UNAVAILABLE],
      [400, PLANNER_ERROR.REJECTED],
      [404, PLANNER_ERROR.REJECTED],
    ];
    for (const [status, code] of expected) {
      fake.behaviors.push({ kind: 'status', status });
      const result = await provider.draft(request());
      assert.deepEqual(result, { ok: false, errorCode: code }, `status ${status}`);
    }
    assert.equal(fake.calls.length, expected.length, 'one request per answer');
  } finally {
    await fake.close();
  }
});

test('#25 refusal, cut-off, empty text and an error body inside a 200 are classified, never read as an answer', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'finish', finishReason: 'content_filter', content: null });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.REFUSED });

    fake.behaviors.push({ kind: 'finish', finishReason: 'stop', content: '{"replyText":"x"}', refusal: 'I cannot help with that' });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.REFUSED });

    fake.behaviors.push({ kind: 'finish', finishReason: 'length', content: '{"replyText":' });
    const cut = await provider.draft(request());
    assert.equal(!cut.ok && cut.errorCode, PLANNER_ERROR.INVALID);

    fake.behaviors.push({ kind: 'finish', finishReason: 'stop', content: '' });
    const empty = await provider.draft(request());
    assert.equal(!empty.ok && empty.errorCode, PLANNER_ERROR.INVALID);

    fake.behaviors.push({ kind: 'error-body', code: 502 });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE });
    fake.behaviors.push({ kind: 'error-body', code: 429 });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.RATE_LIMITED });
  } finally {
    await fake.close();
  }
});

test('#25 a dropped connection is unavailable and a hang is a timeout within the budget', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'drop' });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE });
    fake.behaviors.push({ kind: 'hang' });
    const startedAt = performance.now();
    assert.deepEqual(await provider.draft(request({ timeoutMs: 400 })), { ok: false, errorCode: PLANNER_ERROR.TIMEOUT });
    assert.ok(performance.now() - startedAt < 1500);
  } finally {
    await fake.close();
  }
});

test('#25 a redirect is not followed, so the key cannot be forwarded to another host', async () => {
  const { fake, provider } = await setup();
  const other = await startFakeOpenRouter();
  try {
    fake.behaviors.push({ kind: 'redirect', location: `${other.baseUrl}/v1/chat/completions` });
    const result = await provider.draft(request());
    assert.deepEqual(result, { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE });
    assert.equal(other.calls.length, 0);
  } finally {
    await fake.close();
    await other.close();
  }
});

test('#25 an unsafe base URL or a missing model or key is refused when the provider is built', () => {
  assert.equal(checkedOpenRouterBase('https://openrouter.ai/api/v1/'), 'https://openrouter.ai/api');
  assert.equal(checkedOpenRouterBase('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
  assert.throws(() => checkedOpenRouterBase('http://openrouter.example.com'), RangeError);
  assert.throws(() => checkedOpenRouterBase('https://openrouter.ai/api?x=1'), RangeError);
  assert.throws(() => createOpenRouterDraftProvider({ apiKey: 'k_fake_key_1', model: ' ' }), RangeError);
  assert.throws(() => createOpenRouterDraftProvider({ apiKey: ' ', model: 'm' }), RangeError);
});
