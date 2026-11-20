import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANTHROPIC_VERSION,
  buildAnthropicDraftBody,
  buildOpenRouterDraftBody,
  createRedactor,
  formatEvidenceLine,
  inspectWav,
  main,
  normalizeBase,
  overallStatus,
  parseCli,
  redactHeaders,
  runProviderChecks,
  safeUrl,
  secretsFromEnv,
  toProviderSchema,
  transcriptionUrl,
  validateDraft,
  wordOverlap,
} from './check-providers.ts';
import type { CheckResult, Deps, Env, Options } from './check-providers.ts';
import plannerDraftSchema from '../contracts/planner-draft.schema.json' with { type: 'json' };
import candidatePlanSchema from '../contracts/candidate-plan.schema.json' with { type: 'json' };

// All responses below are recorded, synthetic shapes. No test touches the network.

const ANTHROPIC_KEY = 'sk-ant-api03-TESTONLY0123456789abcdefghijklmnop';
const OPENAI_KEY = 'sk-proj-TESTONLY0123456789abcdefghijklmnop';
const OPENROUTER_KEY = 'sk-or-v1-TESTONLY0123456789abcdefghijklmnop';
// No known provider prefix: only exact-value redaction can remove it.
const PLAIN_KEY = 'Zq81-plainvalue-0001';

const GOOD_DRAFT = {
  replyText: 'Thanks Alice, Carol will send the vendor checklist to Bob by Friday.',
  taskName: 'Send vendor checklist to Bob',
  dueCandidate: '2026-11-27',
  ambiguityFlags: [],
  evidenceRefs: ['ev_1', 'ev_2'],
  needsClarification: false,
};

function wav(options: { rate?: number; channels?: number; bits?: number; samples?: number; junkChunk?: boolean; silent?: boolean } = {}): Uint8Array {
  const rate = options.rate ?? 16000;
  const channels = options.channels ?? 1;
  const bits = options.bits ?? 16;
  const frames = options.samples ?? 16000;
  const dataBytes = frames * channels * (bits / 8);
  const junk = options.junkChunk ? 8 + 28 : 0;
  const out = new Uint8Array(12 + junk + 24 + 8 + dataBytes);
  const view = new DataView(out.buffer);
  const put = (offset: number, text: string) => [...text].forEach((char, index) => (out[offset + index] = char.charCodeAt(0)));
  put(0, 'RIFF');
  view.setUint32(4, out.length - 8, true);
  put(8, 'WAVE');
  let at = 12;
  if (options.junkChunk) {
    put(at, 'JUNK');
    view.setUint32(at + 4, 28, true);
    at += 8 + 28;
  }
  put(at, 'fmt ');
  view.setUint32(at + 4, 16, true);
  view.setUint16(at + 8, 1, true);
  view.setUint16(at + 10, channels, true);
  view.setUint32(at + 12, rate, true);
  view.setUint32(at + 16, rate * channels * (bits / 8), true);
  view.setUint16(at + 20, channels * (bits / 8), true);
  view.setUint16(at + 22, bits, true);
  at += 24;
  put(at, 'data');
  view.setUint32(at + 4, dataBytes, true);
  for (let index = 0; index < dataBytes; index += 2) view.setInt16(at + 8 + index, options.silent ? 0 : Math.round(Math.sin(index / 20) * 3000), true);
  return out;
}

interface Call {
  url: string;
  init: RequestInit;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function fakeDeps(handler: (call: Call) => Response | Promise<Response>, files: Record<string, Uint8Array> = {}): { deps: Deps; calls: Call[] } {
  const calls: Call[] = [];
  const deps: Deps = {
    fetch: async (url, init) => {
      const call = { url, init };
      calls.push(call);
      return handler(call);
    },
    readFile: async (path) => {
      const file = files[path];
      if (!file) throw new Error('ENOENT');
      return file;
    },
    now: () => new Date('2026-11-24T09:30:00.000Z'),
  };
  return { deps, calls };
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    only: null,
    audioPath: 'sample.wav',
    expect: null,
    owner: 'unset',
    evidenceRef: 'unset',
    timeoutMs: 5000,
    anthropicVersion: ANTHROPIC_VERSION,
    ...overrides,
  };
}

function headerOf(init: RequestInit, name: string): string | undefined {
  // The SDK passes a Headers object, the plain requests of this script pass a record.
  if (init.headers instanceof Headers) return init.headers.get(name) ?? undefined;
  const headers = init.headers as Record<string, string>;
  return headers[name];
}

const anthropicModels = {
  data: [
    { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-09-21T00:00:00Z', lifecycle: 'active' },
    { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-09-01T00:00:00Z', lifecycle: 'active' },
  ],
  has_more: false,
  first_id: 'claude-opus-5-5',
  last_id: 'claude-sonnet-5-5',
};

function anthropicMessage(text: string, stop: string = 'end_turn', extra: Record<string, unknown> = {}): unknown {
  return {
    id: 'msg_synthetic',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text }],
    stop_reason: stop,
    stop_details: null,
    usage: { input_tokens: 300, output_tokens: 90 },
    ...extra,
  };
}

function anthropicHandler(draftResponse: () => Response): (call: Call) => Response {
  return (call) => {
    if (call.url.includes('/v1/models')) return json(anthropicModels);
    if (call.url.endsWith('/v1/messages')) return draftResponse();
    throw new Error(`unexpected url ${call.url}`);
  };
}

const plannerEnv: Env = { PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: ANTHROPIC_KEY, PLANNER_MODEL: 'claude-opus-5-5' };

// --- redaction -------------------------------------------------------------------------------------------------

test('PROVIDER-CHECK redaction removes env secrets, key shapes, bearer values and base64 blobs', () => {
  const redact = createRedactor([ANTHROPIC_KEY, 'short']);
  const text = [
    `key ${ANTHROPIC_KEY}`,
    `header Bearer ${OPENAI_KEY}`,
    `other ${OPENROUTER_KEY}`,
    '{"x-api-key": "abcdef123456"}',
    `blob ${'QUJD'.repeat(80)}`,
    'short stays because it is under six characters',
  ].join('\n');
  const out = redact(text);
  for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, OPENROUTER_KEY, 'abcdef123456', 'QUJDQUJDQUJD']) {
    assert.ok(!out.includes(secret), `leaked ${secret.slice(0, 8)}`);
  }
  assert.match(out, /\[base64 320 chars\]/);
  assert.match(out, /short stays/);
});

test('PROVIDER-CHECK redactHeaders hides credential headers and keeps the rest', () => {
  const redact = createRedactor([]);
  const out = redactHeaders({ 'x-api-key': ANTHROPIC_KEY, authorization: `Bearer ${OPENAI_KEY}`, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' }, redact);
  assert.equal(out['x-api-key'], '[redacted]');
  assert.equal(out.authorization, '[redacted]');
  assert.equal(out['anthropic-version'], '2026-10-21');
});

test('PROVIDER-CHECK secretsFromEnv picks credential-looking variables only', () => {
  const secrets = secretsFromEnv({ PLANNER_API_KEY: 'aaaaaaaa', TELEGRAM_BOT_TOKEN: 'bbbbbbbb', PORT: '8787', NODE_ENV: 'production' });
  assert.deepEqual(secrets.sort(), ['aaaaaaaa', 'bbbbbbbb']);
});

test('PROVIDER-CHECK safeUrl drops credentials and fragments', () => {
  assert.equal(safeUrl('https://user:pw@example.com/v1/models?limit=1#frag'), 'https://example.com/v1/models?limit=1');
  assert.equal(safeUrl('not a url'), null);
});

test('PROVIDER-CHECK normalizeBase enforces https, no credentials, no trailing /v1', () => {
  assert.deepEqual(normalizeBase('https://api.anthropic.com/'), { ok: true, base: 'https://api.anthropic.com', loopback: false });
  assert.deepEqual(normalizeBase('https://openrouter.ai/api/v1'), { ok: true, base: 'https://openrouter.ai/api', loopback: false });
  assert.deepEqual(normalizeBase('http://127.0.0.1:9000'), { ok: true, base: 'http://127.0.0.1:9000', loopback: true });
  assert.equal(normalizeBase('http://stt.example.com').ok, false);
  assert.equal(normalizeBase('https://user:pw@example.com').ok, false);
  assert.equal(normalizeBase('https://example.com?key=1').ok, false);
  assert.equal(normalizeBase('nope').ok, false);
});

// --- schema ----------------------------------------------------------------------------------------------------

test('PROVIDER-CHECK planner draft schema accepts a good draft and a null due date', () => {
  assert.deepEqual(validateDraft(GOOD_DRAFT, ['ev_1', 'ev_2', 'ev_3']), { ok: true, issues: [] });
  assert.equal(validateDraft({ ...GOOD_DRAFT, dueCandidate: null, ambiguityFlags: ['DUE_UNCLEAR'] }, ['ev_1', 'ev_2']).ok, true);
  assert.equal(validateDraft({ ...GOOD_DRAFT, dueCandidate: '2026-11-27T09:30' }, ['ev_1', 'ev_2']).ok, true);
});

test('PROVIDER-CHECK planner draft schema rejects bad shapes', () => {
  const refs = ['ev_1', 'ev_2', 'ev_3'];
  const cases: Array<[string, unknown]> = [
    ['extra field', { ...GOOD_DRAFT, action: 'delete' }],
    ['missing field', { ...GOOD_DRAFT, taskName: undefined }],
    ['empty reply', { ...GOOD_DRAFT, replyText: '   ' }],
    ['control char in task', { ...GOOD_DRAFT, taskName: 'a\nb' }],
    ['task too long', { ...GOOD_DRAFT, taskName: 'x'.repeat(201) }],
    ['bad due format', { ...GOOD_DRAFT, dueCandidate: 'next Friday' }],
    ['unknown flag', { ...GOOD_DRAFT, ambiguityFlags: ['MAYBE'] }],
    ['duplicate flag', { ...GOOD_DRAFT, ambiguityFlags: ['DUE_UNCLEAR', 'DUE_UNCLEAR'] }],
    ['too many flags', { ...GOOD_DRAFT, ambiguityFlags: ['DUE_UNCLEAR', 'TEXT_UNCLEAR', 'RECIPIENT_UNCLEAR', 'X'] }],
    ['bad ref chars', { ...GOOD_DRAFT, evidenceRefs: ['ev 1'] }],
    ['clarification not boolean', { ...GOOD_DRAFT, needsClarification: 'no' }],
    ['not an object', 'text'],
    ['array', []],
    ['13 evidence refs', { ...GOOD_DRAFT, evidenceRefs: Array.from({ length: 13 }, (_, index) => `ev_${index}`) }],
    ['no evidence refs', { ...GOOD_DRAFT, evidenceRefs: [] }],
    ['reply too long', { ...GOOD_DRAFT, replyText: 'x'.repeat(4097) }],
    ['bidi override in task', { ...GOOD_DRAFT, taskName: 'Send \u202Efdp.exe' }],
    ['bidi override in reply', { ...GOOD_DRAFT, replyText: 'ok \u202E' }],
    ['next line in task', { ...GOOD_DRAFT, taskName: 'a\u0085b' }],
    ['line separator in task', { ...GOOD_DRAFT, taskName: 'a\u2028b' }],
    ['lone surrogate in task', { ...GOOD_DRAFT, taskName: 'a\uD800b' }],
    ['zero-width only task', { ...GOOD_DRAFT, taskName: '\u200B' }],
    ['zero-width only reply', { ...GOOD_DRAFT, replyText: '\u200B\u200B' }],
    ['byte order mark in reply', { ...GOOD_DRAFT, replyText: 'ok\uFEFF' }],
  ];
  for (const [name, value] of cases) assert.equal(validateDraft(value, refs).ok, false, name);
});

test('PROVIDER-CHECK draft checks beyond the schema: real calendar date and supplied evidence ids', () => {
  const impossible = validateDraft({ ...GOOD_DRAFT, dueCandidate: '2026-02-30' }, ['ev_1', 'ev_2']);
  assert.equal(impossible.ok, false);
  assert.match(impossible.issues.join(), /calendar date/);
  const foreign = validateDraft({ ...GOOD_DRAFT, evidenceRefs: ['ev_1', 'ev_99'] }, ['ev_1', 'ev_2']);
  assert.equal(foreign.ok, false);
  assert.match(foreign.issues.join(), /not in the input/);
});

test('PROVIDER-CHECK issues never echo the offending value', () => {
  const result = validateDraft({ ...GOOD_DRAFT, taskName: `secret-${ANTHROPIC_KEY}\n` }, []);
  assert.equal(result.ok, false);
  assert.ok(!result.issues.join().includes(ANTHROPIC_KEY));
});

test('PROVIDER-CHECK provider schema drops unsupported keywords and keeps the structure', () => {
  const sent = toProviderSchema(plannerDraftSchema) as Record<string, unknown>;
  const text = JSON.stringify(sent);
  for (const keyword of ['"pattern"', '"minLength"', '"maxLength"', '"maxItems"', '"uniqueItems"', '"$schema"', '"$id"']) {
    assert.ok(!text.includes(keyword), keyword);
  }
  assert.equal(sent.additionalProperties, false);
  assert.deepEqual(sent.required, (plannerDraftSchema as { required: string[] }).required);
  const properties = sent.properties as Record<string, { description?: string }>;
  assert.match(properties.taskName?.description ?? '', /at most 200 characters/);
  assert.match(properties.ambiguityFlags?.description ?? '', /at most 3 items/);
  // The original schema object is not mutated.
  assert.ok(JSON.stringify(plannerDraftSchema).includes('"maxLength"'));
});

// --- request shapes --------------------------------------------------------------------------------------------

test('PROVIDER-CHECK anthropic draft body uses output_config.format and none of the removed sampling parameters', () => {
  const body = buildAnthropicDraftBody('claude-opus-5-5') as Record<string, any>;
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.output_config.format.schema.type, 'object');
  assert.equal(body.messages[0].role, 'user');
  for (const removed of ['temperature', 'top_p', 'top_k', 'thinking', 'output_format']) assert.ok(!(removed in body), removed);
  assert.match(body.messages[0].content, /\[ev_1\]/);
});

test('#25 the Anthropic draft check sends the request shape of the server: SDK, fallback beta, cached system block, medium effort', async () => {
  const { deps, calls } = fakeDeps(anthropicHandler(() => json(anthropicMessage(JSON.stringify(GOOD_DRAFT), 'end_turn', { model: 'claude-served-by-fallback' }), 200, { 'request-id': 'req_shape_1' })));
  const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
  const planner = report.results[0]!;
  assert.equal(planner.status, 'PASS', planner.summary);
  const call = calls[1]!;
  assert.equal(headerOf(call.init, 'anthropic-beta'), 'server-side-fallback-2026-07-01');
  assert.equal(headerOf(call.init, 'anthropic-version'), ANTHROPIC_VERSION);
  assert.ok(headerOf(call.init, 'x-api-key') === ANTHROPIC_KEY || headerOf(call.init, 'authorization') === `Bearer ${ANTHROPIC_KEY}`, 'the key travels in a header');
  assert.equal(call.init.redirect, 'error');
  const sent = JSON.parse(String(call.init.body));
  assert.equal(sent.max_tokens, 16000);
  assert.equal(sent.fallbacks, 'default');
  assert.deepEqual(sent.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(sent.output_config.effort, 'medium');
  assert.equal(sent.messages.length, 1);
  assert.ok(!('betas' in sent), 'the beta travels as a header, not in the body');
  for (const removed of ['temperature', 'top_p', 'top_k', 'thinking']) assert.ok(!(removed in sent), removed);
  // The model that served the request is the one recorded, and the request id is shown.
  assert.match(planner.configuration, /served_model=claude-served-by-fallback/);
  assert.match(report.lines.join('\n'), /request-id=req_shape_1/);
  assert.match(report.lines.join('\n'), /anthropic-beta/);
});

test('#25 the Anthropic draft check does not retry: a 529 is one request and an inconclusive result', async () => {
  const { deps, calls } = fakeDeps(anthropicHandler(() => json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 529)));
  const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'NOT_RUN');
  assert.equal(report.exitCode, 2);
  assert.equal(calls.filter((call) => call.url.endsWith('/v1/messages')).length, 1);
  assert.match(report.lines.join('\n'), /transient, result inconclusive/);
});

test('#25 the Anthropic draft check follows no redirect and a dropped connection is inconclusive', async () => {
  const { deps } = fakeDeps(
    anthropicHandler(() => {
      throw new TypeError('fetch failed');
    }),
  );
  const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'NOT_RUN');
  assert.match(report.lines.join('\n'), /request did not complete/);
  assert.ok(!report.lines.join('\n').includes(ANTHROPIC_KEY));
});

test('PROVIDER-CHECK openrouter draft body asks for strict json_schema and no data collection', () => {
  const body = buildOpenRouterDraftBody('vendor/model') as Record<string, any>;
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.strict, true);
  assert.equal(body.response_format.json_schema.schema.additionalProperties, false);
  assert.deepEqual(body.provider, { require_parameters: true, data_collection: 'deny' });
  assert.equal(body.messages[0].role, 'system');
});

// --- anthropic flow --------------------------------------------------------------------------------------------

test('PROVIDER-CHECK anthropic PASS: lists models, sends one structured request, validates the draft', async () => {
  const { deps, calls } = fakeDeps(anthropicHandler(() => json(anthropicMessage(JSON.stringify(GOOD_DRAFT)), 200, { 'request-id': 'req_synthetic_1' })));
  const report = await runProviderChecks(plannerEnv, options({ only: 'planner', owner: 'maintainer', evidenceRef: 'issue-5#comment' }), deps);
  const planner = report.results[0]!;
  assert.equal(planner.status, 'PASS', planner.summary);
  assert.equal(report.exitCode, 0);
  assert.equal(report.status, 'PARTIAL');

  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.init.method, 'GET');
  assert.match(calls[0]!.url, /^https:\/\/api\.anthropic\.com\/v1\/models\?limit=1000$/);
  assert.equal(headerOf(calls[0]!.init, 'x-api-key'), ANTHROPIC_KEY);
  assert.equal(headerOf(calls[0]!.init, 'anthropic-version'), ANTHROPIC_VERSION);
  assert.equal(calls[1]!.init.method, 'POST');
  assert.equal(calls[1]!.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headerOf(calls[1]!.init, 'content-type'), 'application/json');
  const sent = JSON.parse(String(calls[1]!.init.body));
  assert.equal(sent.model, 'claude-opus-5-5');
  assert.equal(sent.output_config.format.type, 'json_schema');
  assert.match(planner.configuration, /planner_model=claude-opus-5-5/);
  assert.match(planner.configuration, /served_model=claude-opus-5-5/);

  const out = report.lines.join('\n');
  assert.match(out, /claude-opus-5-5 \(lifecycle=active created=2026-09-21\)/);
  assert.match(out, /request-id=req_synthetic_1/);
  assert.ok(!out.includes(ANTHROPIC_KEY));
});

test('PROVIDER-CHECK anthropic model list is followed across pages', async () => {
  let page = 0;
  const { deps, calls } = fakeDeps((call) => {
    if (call.url.includes('/v1/models')) {
      page += 1;
      return page === 1
        ? json({ data: [{ id: 'claude-sonnet-5-5' }], has_more: true, last_id: 'claude-sonnet-5-5' })
        : json({ data: [{ id: 'claude-opus-5-5' }], has_more: false, last_id: 'claude-opus-5-5' });
    }
    return json(anthropicMessage(JSON.stringify(GOOD_DRAFT)));
  });
  const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'PASS');
  assert.match(calls[1]!.url, /after_id=claude-sonnet-5-5/);
});

test('PROVIDER-CHECK anthropic without PLANNER_MODEL records the model list and is NOT_RUN', async () => {
  const { deps, calls } = fakeDeps(anthropicHandler(() => json({})));
  const report = await runProviderChecks({ ...plannerEnv, PLANNER_MODEL: undefined }, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'NOT_RUN');
  assert.equal(report.exitCode, 2);
  assert.equal(calls.length, 1);
  assert.match(report.lines.join('\n'), /claude-sonnet-5-5/);
});

test('PROVIDER-CHECK anthropic model that is not listed fails before the draft call', async () => {
  const { deps, calls } = fakeDeps(anthropicHandler(() => json({})));
  const report = await runProviderChecks({ ...plannerEnv, PLANNER_MODEL: 'claude-imaginary' }, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'FAIL');
  assert.equal(report.exitCode, 1);
  assert.equal(calls.length, 1);
  assert.match(report.results[0]!.summary, /not in the model list/);
});

test('PROVIDER-CHECK anthropic failures: bad schema, bad JSON, refusal, cut-off, definite HTTP errors', async () => {
  const scenarios: Array<[string, () => Response | Promise<Response>, RegExp]> = [
    ['schema violation', () => json(anthropicMessage(JSON.stringify({ ...GOOD_DRAFT, extra: 1 }))), /additional properties/],
    ['unknown evidence', () => json(anthropicMessage(JSON.stringify({ ...GOOD_DRAFT, evidenceRefs: ['ev_77'] }))), /not in the input/],
    ['not json', () => json(anthropicMessage('Here is the draft: ...')), /not valid JSON/],
    ['refusal', () => json(anthropicMessage('', 'refusal', { stop_details: { type: 'refusal', category: 'general_harms' }, content: [] })), /refused/],
    ['max tokens', () => json(anthropicMessage('{"replyText":', 'max_tokens')), /token limit/],
    ['no text', () => json(anthropicMessage('', 'end_turn', { content: [] })), /no text/],
    ['401', () => json({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${ANTHROPIC_KEY}` } }, 401), /HTTP 401 authentication_error/],
    ['400', () => json({ type: 'error', error: { type: 'invalid_request_error', message: 'schema is too complex' } }, 400), /HTTP 400 invalid_request_error/],
  ];
  for (const [name, respond, expected] of scenarios) {
    const { deps } = fakeDeps(anthropicHandler(respond as () => Response));
    const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
    const planner = report.results[0]!;
    assert.equal(planner.status, 'FAIL', name);
    assert.match(`${planner.summary}\n${report.lines.join('\n')}`, expected, name);
    assert.equal(report.exitCode, 1, name);
    assert.ok(!report.lines.join('\n').includes(ANTHROPIC_KEY), `${name}: key leaked`);
    assert.ok(!report.evidenceLine.includes(ANTHROPIC_KEY), `${name}: key in evidence line`);
  }
});

test('PROVIDER-CHECK planner is NOT_RUN without provider or key, and does not call the network', async () => {
  for (const env of [{}, { PLANNER_PROVIDER: 'none' }, { PLANNER_PROVIDER: 'anthropic' }, { PLANNER_PROVIDER: 'openrouter', PLANNER_API_KEY: '  ' }]) {
    const { deps, calls } = fakeDeps(() => json({}));
    const report = await runProviderChecks(env, options({ only: 'planner' }), deps);
    assert.equal(report.results[0]!.status, 'NOT_RUN');
    assert.equal(report.status, 'NOT_RUN');
    assert.equal(report.exitCode, 2);
    assert.equal(calls.length, 0);
  }
});

test('PROVIDER-CHECK planner on a loopback endpoint is NOT_RUN so a local fake never counts as a provider', async () => {
  const { deps, calls } = fakeDeps(() => json({}));
  const report = await runProviderChecks({ ...plannerEnv, PLANNER_API_BASE_URL: 'http://127.0.0.1:9999' }, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'NOT_RUN');
  assert.equal(calls.length, 0);
});

test('PROVIDER-CHECK planner rejects plain http and credentials in the base URL', async () => {
  for (const base of ['http://api.example.com', 'https://user:pw@api.example.com']) {
    const { deps, calls } = fakeDeps(() => json({}));
    const report = await runProviderChecks({ ...plannerEnv, PLANNER_API_BASE_URL: base }, options({ only: 'planner' }), deps);
    assert.equal(report.results[0]!.status, 'FAIL');
    assert.equal(calls.length, 0);
    assert.ok(!report.lines.join('\n').includes('pw@'));
  }
});

// --- openrouter flow -------------------------------------------------------------------------------------------

test('PROVIDER-CHECK openrouter PASS with a recorded chat completion', async () => {
  const { deps, calls } = fakeDeps((call) => {
    if (call.url.endsWith('/v1/models')) return json({ data: [{ id: 'vendor/model-a' }, { id: 'vendor/model-b' }] });
    return json({
      id: 'gen-synthetic',
      model: 'vendor/model-a',
      provider: 'Synthetic Host',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(GOOD_DRAFT) } }],
    });
  });
  const env: Env = { PLANNER_PROVIDER: 'openrouter', PLANNER_API_KEY: OPENROUTER_KEY, PLANNER_MODEL: 'vendor/model-a' };
  const report = await runProviderChecks(env, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'PASS', report.results[0]!.summary);
  assert.equal(calls[0]!.url, 'https://openrouter.ai/api/v1/models');
  assert.equal(calls[1]!.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(headerOf(calls[1]!.init, 'authorization'), `Bearer ${OPENROUTER_KEY}`);
  const sent = JSON.parse(String(calls[1]!.init.body));
  assert.equal(sent.response_format.json_schema.strict, true);
  assert.match(report.results[0]!.configuration, /upstream_provider=Synthetic_Host/);
  assert.match(report.results[0]!.configuration, /data_collection=deny/);
  assert.ok(!report.lines.join('\n').includes(OPENROUTER_KEY));
});

test('PROVIDER-CHECK openrouter fails on a refusal, an unknown model and invalid content', async () => {
  const env: Env = { PLANNER_PROVIDER: 'openrouter', PLANNER_API_KEY: OPENROUTER_KEY, PLANNER_MODEL: 'vendor/model-a' };
  const models = { data: [{ id: 'vendor/model-a' }] };
  const run = async (e: Env, content: unknown) => {
    const { deps } = fakeDeps((call) => (call.url.endsWith('/v1/models') ? json(models) : json(content)));
    return runProviderChecks(e, options({ only: 'planner' }), deps);
  };
  const refusal = await run(env, { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }] });
  assert.equal(refusal.results[0]!.status, 'FAIL');
  const invalid = await run(env, { choices: [{ finish_reason: 'stop', message: { content: '{"replyText":1}' } }] });
  assert.equal(invalid.results[0]!.status, 'FAIL');
  const unknownCalls: string[] = [];
  const { deps: unknownDeps } = fakeDeps((call) => {
    unknownCalls.push(call.url);
    return call.url.endsWith('/v1/models') ? json(models) : json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(GOOD_DRAFT) } }] });
  });
  const unknown = await runProviderChecks({ ...env, PLANNER_MODEL: 'vendor/other' }, options({ only: 'planner' }), unknownDeps);
  assert.equal(unknown.results[0]!.status, 'FAIL');
  assert.match(unknown.results[0]!.summary, /not in the catalog/);
  assert.deepEqual(unknownCalls, ['https://openrouter.ai/api/v1/models']);
});

// --- wav and stt -----------------------------------------------------------------------------------------------

test('PROVIDER-CHECK WAV inspection accepts 16 kHz mono 16-bit and skips extra chunks', () => {
  const info = inspectWav(wav({ junkChunk: true }));
  assert.equal(info.ok, true, info.problems.join());
  assert.equal(info.durationMs, 1000);
  assert.equal(info.sampleRate, 16000);
});

test('PROVIDER-CHECK WAV inspection rejects other formats, empty and overlong audio', () => {
  assert.match(inspectWav(wav({ rate: 44100 })).problems.join(), /16000 Hz/);
  assert.match(inspectWav(wav({ channels: 2 })).problems.join(), /mono/);
  assert.match(inspectWav(wav({ bits: 8 })).problems.join(), /16-bit/);
  assert.match(inspectWav(wav({ samples: 10 })).problems.join(), /shorter/);
  assert.match(inspectWav(wav({ samples: 16000 * 16 })).problems.join(), /longer/);
  assert.match(inspectWav(new TextEncoder().encode('RIFF....not a wav at all, definitely not'.padEnd(60, 'x'))).problems.join(), /RIFF/);
  assert.equal(inspectWav(new Uint8Array(10)).ok, false);
});

test('PROVIDER-CHECK word overlap and endpoint helpers', () => {
  assert.equal(wordOverlap('Send the vendor checklist', 'please send the vendor checklist'), 1);
  assert.equal(wordOverlap('Send the vendor checklist', 'unrelated words only'), 0);
  assert.equal(wordOverlap('', 'anything'), 1);
  assert.equal(transcriptionUrl('https://api.openai.com'), 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(transcriptionUrl('https://stt.example.com/v1/audio/transcriptions'), 'https://stt.example.com/v1/audio/transcriptions');
});

const sttEnv: Env = { STT_API_KEY: OPENAI_KEY, STT_MODEL: 'synthetic-transcribe' };

test('PROVIDER-CHECK OpenAI transcription PASS sends multipart with the WAV and a bearer key', async () => {
  const { deps, calls } = fakeDeps(() => json({ text: 'Please send the vendor checklist to Bob by Friday.' }, 200, { 'x-request-id': 'req_stt_1' }), { 'sample.wav': wav() });
  const report = await runProviderChecks(sttEnv, options({ only: 'stt', expect: 'Please send the vendor checklist to Bob by Friday' }), deps);
  const stt = report.results[0]!;
  assert.equal(stt.status, 'PASS', stt.summary);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(headerOf(calls[0]!.init, 'authorization'), `Bearer ${OPENAI_KEY}`);
  const form = calls[0]!.init.body as FormData;
  assert.equal(form.get('model'), 'synthetic-transcribe');
  const file = form.get('file') as File;
  assert.equal(file.name, 'sample.wav');
  assert.equal(file.type, 'audio/wav');
  assert.equal(file.size, wav().byteLength);
  assert.match(stt.configuration, /stt=openai/);
  assert.match(stt.configuration, /sample=16kHz-mono-wav/);
  const out = report.lines.join('\n');
  assert.ok(!out.includes(OPENAI_KEY));
  assert.match(out, /multipart file=sample\.wav/);
  assert.match(out, /1000 ms/);
});

test('PROVIDER-CHECK self-hosted transcription needs no key and uses the configured server', async () => {
  const { deps, calls } = fakeDeps(() => json({ text: 'send the vendor checklist' }), { 'sample.wav': wav() });
  const env: Env = { STT_API_BASE_URL: 'https://stt.internal.example/v1', STT_MODEL: 'whisper-small' };
  const report = await runProviderChecks(env, options({ only: 'stt', expect: 'send the vendor checklist' }), deps);
  assert.equal(report.results[0]!.status, 'PASS');
  assert.equal(calls[0]!.url, 'https://stt.internal.example/v1/audio/transcriptions');
  assert.equal(headerOf(calls[0]!.init, 'authorization'), undefined);
  assert.match(report.results[0]!.configuration, /stt=self-hosted/);
});

test('PROVIDER-CHECK transcription fails on empty text, expectation mismatch, HTTP error and a bad sample', async () => {
  const files = { 'sample.wav': wav() };
  const empty = fakeDeps(() => json({ text: '  ' }), files);
  assert.equal((await runProviderChecks(sttEnv, options({ only: 'stt' }), empty.deps)).results[0]!.status, 'FAIL');

  const mismatch = fakeDeps(() => json({ text: 'completely different sentence here' }), files);
  const mismatchReport = await runProviderChecks(sttEnv, options({ only: 'stt', expect: 'send the vendor checklist to Bob' }), mismatch.deps);
  assert.equal(mismatchReport.results[0]!.status, 'FAIL');
  assert.match(mismatchReport.results[0]!.summary, /does not match/);

  const denied = fakeDeps(() => json({ error: { message: `bad key ${OPENAI_KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } }, 401), files);
  const deniedReport = await runProviderChecks(sttEnv, options({ only: 'stt' }), denied.deps);
  assert.equal(deniedReport.results[0]!.status, 'FAIL');
  assert.ok(!deniedReport.lines.join('\n').includes(OPENAI_KEY));

  const stereo = fakeDeps(() => json({ text: 'x' }), { 'sample.wav': wav({ channels: 2 }) });
  const stereoReport = await runProviderChecks(sttEnv, options({ only: 'stt' }), stereo.deps);
  assert.equal(stereoReport.results[0]!.status, 'FAIL');
  assert.equal(stereo.calls.length, 0);
});

test('PROVIDER-CHECK transcription is NOT_RUN without key, model or sample file', async () => {
  const files = { 'sample.wav': wav() };
  const noKey = fakeDeps(() => json({}), files);
  const noKeyReport = await runProviderChecks({ STT_MODEL: 'm' }, options({ only: 'stt' }), noKey.deps);
  assert.equal(noKeyReport.results[0]!.status, 'NOT_RUN');
  assert.equal(noKeyReport.exitCode, 2);
  assert.equal(noKey.calls.length, 0);

  const noModel = fakeDeps(() => json({}), files);
  assert.equal((await runProviderChecks({ STT_API_KEY: OPENAI_KEY }, options({ only: 'stt' }), noModel.deps)).results[0]!.status, 'NOT_RUN');

  const noFile = fakeDeps(() => json({}));
  const noFileReport = await runProviderChecks(sttEnv, options({ only: 'stt' }), noFile.deps);
  assert.equal(noFileReport.results[0]!.status, 'NOT_RUN');
  assert.match(noFileReport.results[0]!.summary, /sample WAV not found/);
  assert.equal(noFile.calls.length, 0);
});

test('PROVIDER-CHECK stt rejects plain http to a remote server', async () => {
  const { deps, calls } = fakeDeps(() => json({}), { 'sample.wav': wav() });
  const report = await runProviderChecks({ STT_API_BASE_URL: 'http://stt.example.com', STT_MODEL: 'm' }, options({ only: 'stt' }), deps);
  assert.equal(report.results[0]!.status, 'FAIL');
  assert.equal(calls.length, 0);
});

// --- report and cli --------------------------------------------------------------------------------------------

function result(component: 'planner' | 'stt', status: CheckResult['status']): CheckResult {
  return { component, status, summary: '', details: [], configuration: '', nextAction: '' };
}

test('PROVIDER-CHECK overall status combines the two checks', () => {
  assert.equal(overallStatus([result('planner', 'PASS'), result('stt', 'PASS')]), 'PASS');
  assert.equal(overallStatus([result('planner', 'PASS'), result('stt', 'NOT_RUN')]), 'PARTIAL');
  assert.equal(overallStatus([result('planner', 'PASS')]), 'PARTIAL');
  assert.equal(overallStatus([result('planner', 'NOT_RUN'), result('stt', 'NOT_RUN')]), 'NOT_RUN');
  assert.equal(overallStatus([result('planner', 'PASS'), result('stt', 'FAIL')]), 'FAIL');
});

test('PROVIDER-CHECK evidence line has exactly seven fields in the register order', () => {
  const line = formatEvidenceLine({
    status: 'NOT_RUN',
    owner: 'a; b',
    decidedAt: '2026-11-24T09:30:00.000Z',
    configuration: 'planner=none\nstt=openai',
    evidenceRef: 'unset',
    nextAction: 'set keys; rerun',
  });
  const fields = line.split('; ');
  assert.equal(fields.length, 7);
  assert.equal(fields[0], 'PROVIDER-CHECK');
  assert.equal(fields[1], 'NOT_RUN');
  assert.equal(fields[3], '2026-11-24T09:30:00.000Z');
  assert.equal(fields[4], 'planner=none,stt=openai');
  assert.equal(fields[6], 'set keys, rerun');
});

test('PROVIDER-CHECK full run with both checks passing ends with a PASS evidence line and exit code 0', async () => {
  const { deps } = fakeDeps(
    (call) => {
      if (call.url.includes('/v1/models')) return json(anthropicModels);
      if (call.url.endsWith('/v1/messages')) return json(anthropicMessage(JSON.stringify(GOOD_DRAFT)));
      return json({ text: 'Please send the vendor checklist to Bob by Friday' });
    },
    { 'sample.wav': wav() },
  );
  const env: Env = { ...plannerEnv, ...sttEnv };
  const report = await runProviderChecks(
    env,
    options({ owner: 'maintainer', evidenceRef: 'https://example.invalid/issue-5#note', expect: 'Please send the vendor checklist to Bob by Friday' }),
    deps,
  );
  assert.equal(report.status, 'PASS');
  assert.equal(report.exitCode, 0);
  const fields = report.evidenceLine.split('; ');
  assert.equal(fields.length, 7);
  assert.equal(fields[1], 'PASS');
  assert.equal(fields[2], 'maintainer');
  assert.match(fields[4]!, /planner=anthropic .*planner_model=claude-opus-5-5 .*stt=openai .*stt_model=synthetic-transcribe/);
  const printed = report.lines.join('\n');
  for (const secret of [ANTHROPIC_KEY, OPENAI_KEY]) assert.ok(!printed.includes(secret));
});

test('PROVIDER-CHECK with no keys the CLI prints NOT_RUN and returns exit code 2', async () => {
  const { deps, calls } = fakeDeps(() => json({}));
  const printed: string[] = [];
  const code = await main(['--audio', 'missing.wav'], {}, deps, (line) => printed.push(line));
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
  const text = printed.join('\n');
  assert.match(text, /PROVIDER-CHECK; NOT_RUN; unset; 2026-11-24T09:30:00\.000Z;/);
});

test('PROVIDER-CHECK cli argument parsing', () => {
  assert.deepEqual(parseCli(['--help']), { help: true });
  assert.ok('error' in parseCli(['--only', 'both']));
  assert.ok('error' in parseCli(['--timeout-ms', '5']));
  assert.ok('error' in parseCli(['--unknown']));
  assert.ok('error' in parseCli(['--api-key', 'x']));
  const parsed = parseCli(['--only', 'stt', '--audio', 'a.wav', '--expect', 'hello', '--owner', 'me', '--evidence-ref', 'ref']);
  assert.ok('options' in parsed);
  if ('options' in parsed) {
    assert.equal(parsed.options.only, 'stt');
    assert.equal(parsed.options.audioPath, 'a.wav');
    assert.equal(parsed.options.expect, 'hello');
    assert.equal(parsed.options.timeoutMs, 60000);
  }
});

// --- exact-value redaction -------------------------------------------------------------------------------------

test('PROVIDER-CHECK exact-value redaction removes a secret that has no recognizable shape', () => {
  const redact = createRedactor([PLAIN_KEY]);
  const out = redact(`the key is ${PLAIN_KEY} and again ${PLAIN_KEY}`);
  assert.ok(!out.includes(PLAIN_KEY));
  assert.equal(out, 'the key is [redacted] and again [redacted]');
  assert.equal(createRedactor([])(PLAIN_KEY), PLAIN_KEY, 'only the exact list can remove an unshaped value');
});

test('PROVIDER-CHECK an unshaped planner key echoed by the server never reaches the output', async () => {
  const env: Env = { PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: PLAIN_KEY, PLANNER_MODEL: 'claude-opus-5-5' };
  const { deps, calls } = fakeDeps((call) => {
    if (call.url.includes('/v1/models')) return json(anthropicModels, 200, { 'request-id': `req-${PLAIN_KEY}` });
    return json({ type: 'error', error: { type: 'invalid_request_error', message: `rejected ${PLAIN_KEY}` } }, 400);
  });
  const report = await runProviderChecks(env, options({ only: 'planner', owner: PLAIN_KEY }), deps);
  assert.equal(calls.length, 2);
  assert.equal(report.results[0]!.status, 'FAIL');
  const printed = [...report.lines, report.evidenceLine, report.results[0]!.summary].join('\n');
  assert.ok(!printed.includes(PLAIN_KEY), 'unshaped key leaked');
  assert.match(printed, /"x-api-key":"\[redacted\]"/);
  assert.match(printed, /rejected \[redacted\]/);
});

test('PROVIDER-CHECK an unshaped self-hosted STT key is sent as a bearer value and never printed', async () => {
  const env: Env = { STT_API_KEY: PLAIN_KEY, STT_API_BASE_URL: 'https://stt.internal.example', STT_MODEL: 'm' };
  const { deps, calls } = fakeDeps(() => json({ error: `bad credential ${PLAIN_KEY}` }, 401), { 'sample.wav': wav() });
  const report = await runProviderChecks(env, options({ only: 'stt' }), deps);
  assert.equal(headerOf(calls[0]!.init, 'authorization'), `Bearer ${PLAIN_KEY}`);
  assert.equal(report.results[0]!.status, 'FAIL');
  const printed = [...report.lines, report.evidenceLine].join('\n');
  assert.ok(!printed.includes(PLAIN_KEY), 'unshaped key leaked');
  assert.match(printed, /"authorization":"\[redacted\]"/);
});

test('PROVIDER-CHECK credential headers are hidden by header name even when the value is unknown', () => {
  const redact = createRedactor([]);
  const out = redactHeaders({ authorization: `Bearer ${PLAIN_KEY}`, 'x-custom-api-key': PLAIN_KEY, 'proxy-authorization': PLAIN_KEY }, redact);
  assert.ok(!JSON.stringify(out).includes(PLAIN_KEY));
});

// --- transport behaviour ---------------------------------------------------------------------------------------

test('PROVIDER-CHECK requests refuse redirects so the api key cannot follow one to another origin', async () => {
  const planner = fakeDeps(anthropicHandler(() => json(anthropicMessage(JSON.stringify(GOOD_DRAFT)))));
  await runProviderChecks(plannerEnv, options({ only: 'planner' }), planner.deps);
  assert.equal(planner.calls.length, 2);
  for (const call of planner.calls) assert.equal(call.init.redirect, 'error');
  const stt = fakeDeps(() => json({ text: 'x' }), { 'sample.wav': wav() });
  await runProviderChecks(sttEnv, options({ only: 'stt', expect: 'x' }), stt.deps);
  assert.equal(stt.calls[0]!.init.redirect, 'error');
});

test('PROVIDER-CHECK transient conditions are inconclusive (NOT_RUN, exit 2), not a failed gate', async () => {
  const scenarios: Array<[string, () => Response | Promise<Response>]> = [
    ['429', () => json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, 429)],
    ['500', () => json({ type: 'error', error: { type: 'api_error', message: 'oops' } }, 500)],
    ['529', () => json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 529)],
    ['network', () => Promise.reject(new TypeError('fetch failed'))],
    ['timeout', () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))],
    [
      'connection dropped mid-body',
      () => {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new TextEncoder().encode('{"type":'));
            } else {
              controller.error(new TypeError('terminated'));
            }
          },
        });
        return new Response(body, { status: 200 });
      },
    ],
  ];
  for (const [name, respond] of scenarios) {
    const { deps } = fakeDeps(anthropicHandler(respond as () => Response));
    const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
    assert.equal(report.results[0]!.status, 'NOT_RUN', name);
    assert.equal(report.exitCode, 2, name);
    assert.match(report.results[0]!.summary, /inconclusive/, name);
    assert.match(report.evidenceLine, /^PROVIDER-CHECK; PARTIAL|^PROVIDER-CHECK; NOT_RUN/, name);
    assert.equal(report.evidenceLine.split('; ').length, 7, name);
  }
});

test('PROVIDER-CHECK definite answers stay FAIL: bad key, bad request, forbidden', async () => {
  for (const status of [400, 401, 403, 404]) {
    const { deps } = fakeDeps(anthropicHandler(() => json({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }, status)));
    const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
    assert.equal(report.results[0]!.status, 'FAIL', String(status));
    assert.equal(report.exitCode, 1, String(status));
  }
});

test('PROVIDER-CHECK a transient STT error is inconclusive', async () => {
  const { deps } = fakeDeps(() => json({ error: 'busy' }, 503), { 'sample.wav': wav() });
  const report = await runProviderChecks(sttEnv, options({ only: 'stt', expect: 'x' }), deps);
  assert.equal(report.results[0]!.status, 'NOT_RUN');
  assert.equal(report.exitCode, 2);
});

// --- speech content --------------------------------------------------------------------------------------------

test('PROVIDER-CHECK speech check needs an expected phrase for a PASS', async () => {
  const { deps, calls } = fakeDeps(() => json({ text: 'Thank you.' }), { 'sample.wav': wav() });
  const report = await runProviderChecks(sttEnv, options({ only: 'stt' }), deps);
  assert.equal(calls.length, 1);
  assert.equal(report.results[0]!.status, 'NOT_RUN');
  assert.equal(report.exitCode, 2);
  assert.match(report.results[0]!.summary, /--expect/);
  assert.match(report.results[0]!.nextAction, /--expect/);
});

test('PROVIDER-CHECK digital silence is rejected before any request is sent', async () => {
  const { deps, calls } = fakeDeps(() => json({ text: 'Thank you.' }), { 'sample.wav': wav({ silent: true }) });
  const report = await runProviderChecks(sttEnv, options({ only: 'stt', expect: 'thank you' }), deps);
  assert.equal(report.results[0]!.status, 'FAIL');
  assert.match(report.results[0]!.summary, /silent/);
  assert.equal(calls.length, 0);
  assert.equal(inspectWav(wav()).ok, true);
  assert.ok(inspectWav(wav()).peak > 1000);
});

// --- planner draft: limits, text safety, dates -----------------------------------------------------------------

const REFS = ['ev_1', 'ev_2', 'ev_3'];

test('PROVIDER-CHECK planner draft boundaries that must pass', () => {
  const edge = [
    { ...GOOD_DRAFT, taskName: 'x'.repeat(200) },
    { ...GOOD_DRAFT, replyText: 'y'.repeat(4096) },
    { ...GOOD_DRAFT, replyText: 'line one\nline two\ttabbed' },
    { ...GOOD_DRAFT, taskName: 'Send \u{1F600} checklist é中' },
    { ...GOOD_DRAFT, evidenceRefs: Array.from({ length: 12 }, (_, index) => `ev_${index}`) },
  ];
  for (const [index, draft] of edge.entries()) {
    const all = [...draft.evidenceRefs];
    assert.deepEqual(validateDraft(draft, all), { ok: true, issues: [] }, `case ${index}`);
  }
});

test('PROVIDER-CHECK planner draft length is enforced in UTF-16 code units, the unit of the outbox validator', () => {
  const title = validateDraft({ ...GOOD_DRAFT, taskName: '\u{1F600}'.repeat(150) }, REFS);
  assert.equal(title.ok, false);
  assert.match(title.issues.join(), /taskName is longer than 200 UTF-16/);
  const reply = validateDraft({ ...GOOD_DRAFT, replyText: '\u{1F600}'.repeat(3000) }, REFS);
  assert.equal(reply.ok, false);
  assert.match(reply.issues.join(), /replyText is longer than 4096 UTF-16/);
  assert.equal(validateDraft({ ...GOOD_DRAFT, taskName: '\u{1F600}'.repeat(100) }, REFS).ok, true);
});

test('PROVIDER-CHECK planner draft consistency rules', () => {
  const clarify = validateDraft({ ...GOOD_DRAFT, needsClarification: true, ambiguityFlags: [] }, REFS);
  assert.equal(clarify.ok, false);
  assert.match(clarify.issues.join(), /no ambiguity flag/);
  assert.equal(validateDraft({ ...GOOD_DRAFT, needsClarification: true, ambiguityFlags: ['TEXT_UNCLEAR'] }, REFS).ok, true);

  const context = { today: '2026-11-24', expectedDue: '2026-11-27' };
  assert.equal(validateDraft(GOOD_DRAFT, REFS, context).ok, true);
  assert.equal(validateDraft({ ...GOOD_DRAFT, dueCandidate: '2026-11-27T09:00' }, REFS, context).ok, true);
  const past = validateDraft({ ...GOOD_DRAFT, dueCandidate: '1999-01-01' }, REFS, context);
  assert.equal(past.ok, false);
  assert.match(past.issues.join(), /in the past/);
  const wrong = validateDraft({ ...GOOD_DRAFT, dueCandidate: '2026-12-15' }, REFS, context);
  assert.equal(wrong.ok, false);
  assert.match(wrong.issues.join(), /does not match/);
  assert.equal(validateDraft({ ...GOOD_DRAFT, dueCandidate: '2026-12-15', ambiguityFlags: ['DUE_UNCLEAR'] }, REFS, context).ok, true);
  assert.equal(validateDraft({ ...GOOD_DRAFT, dueCandidate: null, ambiguityFlags: ['DUE_UNCLEAR'] }, REFS, context).ok, true);
  assert.equal(validateDraft({ ...GOOD_DRAFT, dueCandidate: null }, REFS, context).ok, false);
});

test('PROVIDER-CHECK the planner check rejects a stale due date from the model', async () => {
  const stale = { ...GOOD_DRAFT, dueCandidate: '1999-01-01' };
  const { deps } = fakeDeps(anthropicHandler(() => json(anthropicMessage(JSON.stringify(stale)))));
  const report = await runProviderChecks(plannerEnv, options({ only: 'planner' }), deps);
  assert.equal(report.results[0]!.status, 'FAIL');
  assert.match(report.results[0]!.summary, /in the past/);
});

// --- schema stays aligned with the candidate plan contract ------------------------------------------------------

test('PROVIDER-CHECK planner draft schema does not drift from candidate-plan.schema.json', () => {
  type Schema = {
    properties: Record<string, { pattern?: string; maxLength?: number; maxItems?: number; items?: unknown; description?: string }>;
    $defs?: Record<string, { properties: Record<string, { pattern?: string; maxLength?: number }> }>;
  };
  const draft = plannerDraftSchema as unknown as Schema;
  const plan = candidatePlanSchema as unknown as Schema;
  const notion = plan.$defs!.notionStep!.properties;
  const telegram = plan.$defs!.telegramStep!.properties;

  assert.equal(draft.properties.dueCandidate!.pattern, notion.due!.pattern);
  assert.equal(draft.properties.taskName!.maxLength, notion.title!.maxLength);
  assert.equal(draft.properties.replyText!.maxLength, telegram.text!.maxLength);
  assert.deepEqual(draft.properties.evidenceRefs!.items, plan.properties.evidenceRefs!.items);
  assert.equal(draft.properties.evidenceRefs!.maxItems, plan.properties.evidenceRefs!.maxItems);
  assert.deepEqual(draft.properties.ambiguityFlags, { ...plan.properties.ambiguityFlags, description: draft.properties.ambiguityFlags!.description });

  // The draft patterns are stricter, never looser: whatever they accept, the candidate-plan patterns accept too.
  const planTitle = new RegExp(notion.title!.pattern!, 'u');
  const planText = new RegExp(telegram.text!.pattern!, 'u');
  const draftTitle = new RegExp(draft.properties.taskName!.pattern!, 'u');
  const draftText = new RegExp(draft.properties.replyText!.pattern!, 'u');
  const samples = ['Send checklist', 'a', ' x ', 'tab\there', 'line\nbreak', '\u{1F600} ok', '​', '‮', 'a\u0085b', 'a b', 'a\uD800b', '', '   ', 'a\u0000b', 'a\u007Fb'];
  for (const sample of samples) {
    if (draftTitle.test(sample)) assert.ok(planTitle.test(sample), `title pattern looser than the plan for ${JSON.stringify(sample)}`);
    if (draftText.test(sample)) assert.ok(planText.test(sample), `text pattern looser than the plan for ${JSON.stringify(sample)}`);
  }
  // And the control character rules of the plan are still present in the draft patterns.
  for (const control of ['a\u0000b', 'a\u001Fb', 'a\u007Fb']) {
    assert.equal(draftTitle.test(control), false);
    assert.equal(draftText.test(control), false);
  }
  assert.equal(draftTitle.test('a\nb'), false);
  assert.equal(draftText.test('a\nb'), true);
});

// --- deploy files ----------------------------------------------------------------------------------------------

test('PROVIDER-CHECK Caddyfile drops request headers from the access log and does not cap audio below the app limit', async () => {
  const { readFile } = await import('node:fs/promises');
  const caddyfile = await readFile(new URL('../deploy/Caddyfile', import.meta.url), 'utf8');
  const config = await readFile(new URL('../apps/server/src/config.ts', import.meta.url), 'utf8');
  assert.match(caddyfile, /format filter \{[^}]*wrap json[^}]*fields \{[^}]*request>headers delete/s);
  assert.ok(!/log_credentials/.test(caddyfile.replace(/#.*$/gm, '')));
  const cap = /max_size\s+(\d+)MB/.exec(caddyfile);
  assert.ok(cap, 'max_size is set');
  const limits = [...config.matchAll(/(?:bodyLimitBytes|audioBodyLimitBytes):\s*r\.int\('[A-Z_]+',\s*[\d_]+,\s*[\d_]+,\s*([\d_]+)\)/g)].map((match) => Number(match[1]!.replaceAll('_', '')));
  assert.equal(limits.length, 2, 'both application body limits found');
  assert.ok(Number(cap[1]) * 1_000_000 >= Math.max(...limits), 'Caddy max_size is at least the largest application limit');
});
