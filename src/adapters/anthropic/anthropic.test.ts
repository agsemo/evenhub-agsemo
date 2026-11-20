import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLANNER_ERROR } from '../../agsemo/core/ports.ts';
import type { DraftRequest } from '../../agsemo/core/ports.ts';
import { PLANNER_API_SCHEMA } from '../../agsemo/packs/work/planner-schema.ts';
import { startFakeAnthropic, FAKE_ANTHROPIC_KEY } from './fake-server.ts';
import {
  buildMessagesParams,
  createAnthropicDraftProvider,
  DEFAULT_PLANNER_MODEL,
  PLANNER_MAX_TOKENS,
  SERVER_SIDE_FALLBACK_BETA,
} from './index.ts';

function request(overrides: Partial<DraftRequest> = {}): DraftRequest {
  return { system: 'stable system text', user: 'volatile user text', schema: PLANNER_API_SCHEMA, timeoutMs: 3000, ...overrides };
}

async function setup(options: { model?: string; maxRetries?: number } = {}) {
  const fake = await startFakeAnthropic({ apiKey: FAKE_ANTHROPIC_KEY });
  const provider = createAnthropicDraftProvider({ apiKey: FAKE_ANTHROPIC_KEY, baseURL: fake.baseUrl, ...options });
  return { fake, provider };
}

test('#25 the request uses the current Messages API shape and none of the removed parameters', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'text', text: '{"ok":true}' });
    const result = await provider.draft(request());
    assert.equal(result.ok, true);
    const call = fake.calls[0]!;
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/v1/messages');
    assert.equal(call.authorized, true);
    assert.equal(call.beta, SERVER_SIDE_FALLBACK_BETA);
    const body = call.body!;
    assert.equal(body.model, 'claude-opus-5-5');
    assert.equal(DEFAULT_PLANNER_MODEL, 'claude-opus-5-5');
    assert.equal(body.max_tokens, PLANNER_MAX_TOKENS);
    assert.equal(PLANNER_MAX_TOKENS, 16000);
    assert.equal(body.fallbacks, 'default');
    assert.deepEqual(body.system, [{ type: 'text', text: 'stable system text', cache_control: { type: 'ephemeral' } }]);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'volatile user text' }]);
    const config = body.output_config as { effort: string; format: { type: string; schema: unknown } };
    assert.equal(config.effort, 'medium');
    assert.equal(config.format.type, 'json_schema');
    assert.deepEqual(config.format.schema, PLANNER_API_SCHEMA);
    for (const removed of ['thinking', 'temperature', 'top_p', 'top_k', 'tools', 'tool_choice', 'stop_sequences', 'betas']) {
      assert.equal(removed in body, false, `${removed} must not be sent`);
    }
    // No assistant prefill: the only message is the user's.
    assert.equal((body.messages as unknown[]).length, 1);
  } finally {
    await fake.close();
  }
});

test('#25 PLANNER_MODEL replaces the default model id', async () => {
  const { fake, provider } = await setup({ model: 'claude-test-model' });
  try {
    fake.behaviors.push({ kind: 'text', text: '{}' });
    const result = await provider.draft(request());
    assert.equal(fake.calls[0]!.body!.model, 'claude-test-model');
    assert.equal(result.ok && result.model, 'claude-test-model');
  } finally {
    await fake.close();
  }
});

test('#25 AC4 the model that served the request and the request id come from the response', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'text', text: '{"a":1}', model: 'claude-fallback-model', requestId: 'req_trace_1' });
    const result = await provider.draft(request());
    assert.deepEqual(result, { ok: true, text: '{"a":1}', model: 'claude-fallback-model', requestId: 'req_trace_1' });
  } finally {
    await fake.close();
  }
});

test('#25 thinking blocks are ignored and text blocks are joined', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({
      kind: 'message',
      stopReason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'internal', signature: 'sig' },
        { type: 'text', text: '{"a":' },
        { type: 'text', text: '1}' },
      ],
    });
    const result = await provider.draft(request());
    assert.equal(result.ok && result.text, '{"a":1}');
  } finally {
    await fake.close();
  }
});

test('#25 a refusal is not read as an answer and a cut-off or empty answer is invalid output', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'message', stopReason: 'refusal', content: [], stopDetails: { type: 'refusal', category: 'general_harms' } });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.REFUSED });

    // Even if the refused message carries text, stop_reason is checked first.
    fake.behaviors.push({ kind: 'message', stopReason: 'refusal', content: [{ type: 'text', text: '{"replyText":"x"}' }] });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.REFUSED });

    fake.behaviors.push({ kind: 'message', stopReason: 'max_tokens', content: [{ type: 'text', text: '{"replyText":' }] });
    const cut = await provider.draft(request());
    assert.equal(cut.ok, false);
    assert.equal(!cut.ok && cut.errorCode, PLANNER_ERROR.INVALID);

    fake.behaviors.push({ kind: 'message', stopReason: 'end_turn', content: [{ type: 'thinking', thinking: 'only thoughts', signature: 's' }] });
    const empty = await provider.draft(request());
    assert.equal(!empty.ok && empty.errorCode, PLANNER_ERROR.INVALID);
  } finally {
    await fake.close();
  }
});

test('#25 a 401 is PLANNER_AUTH and is not retried', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'status', status: 401 });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.AUTH });
    assert.equal(fake.calls.length, 1);
  } finally {
    await fake.close();
  }
});

test('#25 a wrong key is rejected by the server and reported as PLANNER_AUTH', async () => {
  const fake = await startFakeAnthropic({ apiKey: FAKE_ANTHROPIC_KEY });
  try {
    const provider = createAnthropicDraftProvider({ apiKey: 'anthropic_other_fake_key_1', baseURL: fake.baseUrl });
    const result = await provider.draft(request());
    assert.equal(!result.ok && result.errorCode, PLANNER_ERROR.AUTH);
    assert.equal(fake.calls[0]!.authorized, false);
  } finally {
    await fake.close();
  }
});

test('#25 a 429 is retried once by the SDK and maps to PLANNER_RATE_LIMITED when it persists', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'status', status: 429, headers: { 'retry-after-ms': '10' } }, { kind: 'text', text: '{"ok":1}' });
    const recovered = await provider.draft(request());
    assert.equal(recovered.ok, true);
    assert.equal(fake.calls.length, 2);

    fake.behaviors.push(
      { kind: 'status', status: 429, headers: { 'retry-after-ms': '10' } },
      { kind: 'status', status: 429, headers: { 'retry-after-ms': '10' } },
    );
    const limited = await provider.draft(request());
    assert.deepEqual(limited, { ok: false, errorCode: PLANNER_ERROR.RATE_LIMITED });
    assert.equal(fake.calls.length, 4, 'one retry and no more');
  } finally {
    await fake.close();
  }
});

test('#25 a 5xx and 529 map to PLANNER_UNAVAILABLE after at most one retry', async () => {
  const { fake, provider } = await setup();
  try {
    for (const status of [500, 502, 529]) {
      const before = fake.calls.length;
      fake.behaviors.push(
        { kind: 'status', status, headers: { 'retry-after-ms': '10' } },
        { kind: 'status', status, headers: { 'retry-after-ms': '10' } },
      );
      const result = await provider.draft(request());
      assert.deepEqual(result, { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE }, `status ${status}`);
      assert.equal(fake.calls.length - before, 2, `status ${status}: one retry`);
    }
  } finally {
    await fake.close();
  }
});

test('#25 a 400 is PLANNER_REJECTED and is not retried', async () => {
  const { fake, provider } = await setup();
  try {
    fake.behaviors.push({ kind: 'status', status: 400 });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.REJECTED });
    assert.equal(fake.calls.length, 1);
  } finally {
    await fake.close();
  }
});

test('#25 a dropped connection is PLANNER_UNAVAILABLE', async () => {
  const { fake, provider } = await setup({ maxRetries: 0 });
  try {
    fake.behaviors.push({ kind: 'drop' });
    assert.deepEqual(await provider.draft(request()), { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE });
  } finally {
    await fake.close();
  }
});

test('#25 a hanging provider ends as PLANNER_TIMEOUT within the caller budget, retries included', async () => {
  const { fake, provider } = await setup();
  try {
    fake.fallback = { kind: 'hang' };
    const startedAt = performance.now();
    const result = await provider.draft(request({ timeoutMs: 700 }));
    const elapsed = performance.now() - startedAt;
    assert.deepEqual(result, { ok: false, errorCode: PLANNER_ERROR.TIMEOUT });
    assert.ok(elapsed < 1800, `the call took ${Math.round(elapsed)} ms, more than the budget allows`);
  } finally {
    await fake.close();
  }
});

test('#25 buildMessagesParams is the one request shape used by the server and the provider check', () => {
  const params = buildMessagesParams({ model: 'm', system: 's', user: 'u', schema: { type: 'object' } });
  assert.deepEqual(Object.keys(params).sort(), ['betas', 'fallbacks', 'max_tokens', 'messages', 'model', 'output_config', 'system']);
});

test('#25 a redirect is never followed, so the key stays with the configured host', async () => {
  const { fake, provider } = await setup();
  const elsewhere = await startFakeAnthropic({ apiKey: FAKE_ANTHROPIC_KEY });
  try {
    fake.behaviors.push(
      { kind: 'status', status: 307, headers: { location: `${elsewhere.baseUrl}/v1/messages` } },
      { kind: 'status', status: 307, headers: { location: `${elsewhere.baseUrl}/v1/messages` } },
    );
    const result = await provider.draft(request());
    assert.deepEqual(result, { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE });
    assert.equal(elsewhere.calls.length, 0);
  } finally {
    await fake.close();
    await elsewhere.close();
  }
});
