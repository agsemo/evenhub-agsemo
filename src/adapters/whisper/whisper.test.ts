import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LogFields, Logger } from '../../agsemo/core/ports.ts';
import { MAX_PCM_BYTES } from '../../agsemo/packs/work/audio.ts';
import { DEFAULT_STT_BASE_URL, MAX_TRANSCRIPT_CHARS, STT_ERROR, checkedSttBaseUrl, createWhisperTranscriber } from './index.ts';
import type { WhisperTranscriberOptions } from './index.ts';
import { FAKE_STT_KEY, startFakeStt } from './fake-server.ts';
import type { FakeStt, FakeSttOptions } from './fake-server.ts';

/** A 16 kHz mono 16-bit PCM WAV carrying a sine tone. */
function toneWav(seconds: number, frequencyHz = 440): Uint8Array {
  const samples = Math.round(seconds * 16_000);
  const pcmBytes = samples * 2;
  return buildWav(pcmBytes, (index) => Math.round(Math.sin((2 * Math.PI * frequencyHz * index) / 16_000) * 12_000));
}

function buildWav(pcmBytes: number, sample: (index: number) => number = () => 1000): Uint8Array {
  const bytes = new Uint8Array(44 + pcmBytes);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, text: string) => [...text].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  write(0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, pcmBytes, true);
  for (let i = 0; i < pcmBytes / 2; i += 1) view.setInt16(44 + i * 2, sample(i), true);
  return bytes;
}

function captureLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const at = (level: string) => (event: string, fields?: LogFields) => {
    lines.push(JSON.stringify({ level, event, ...(fields ?? {}) }));
  };
  return { logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }, lines };
}

async function withFake<T>(
  fakeOptions: FakeSttOptions,
  options: Partial<WhisperTranscriberOptions>,
  body: (ctx: { fake: FakeStt; lines: string[]; transcribe: (audio?: Uint8Array) => ReturnType<ReturnType<typeof createWhisperTranscriber>['transcribe']> }) => Promise<T>,
): Promise<T> {
  const fake = await startFakeStt(fakeOptions);
  const { logger, lines } = captureLogger();
  try {
    const transcriber = createWhisperTranscriber({
      apiBaseUrl: fake.baseUrl,
      apiKey: FAKE_STT_KEY,
      model: 'test-transcribe-model',
      timeoutMs: 5000,
      logger,
      retryDelayMs: 10,
      ...options,
    });
    return await body({ fake, lines, transcribe: (audio = toneWav(1)) => transcriber.transcribe({ audio, mimeType: 'audio/wav' }) });
  } finally {
    await fake.close();
  }
}

test('#26 AC2 a synthetic 5 s 16 kHz mono tone is uploaded intact and transcribed by the fake', async () => {
  // The fake derives its answer from the tone it received, so the text proves the bytes arrived unchanged.
  const respond = (call: { file: { data: Uint8Array | null } | null }) => {
    const data = call.file?.data;
    if (!data) return 'no audio';
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let crossings = 0;
    let previous = view.getInt16(44, true);
    for (let at = 46; at + 2 <= data.byteLength; at += 2) {
      const current = view.getInt16(at, true);
      if ((previous < 0) !== (current < 0)) crossings += 1;
      previous = current;
    }
    return `tone of ${Math.round(crossings / 2 / 5)} hertz`;
  };
  await withFake({ keepAudio: true, respond, apiKey: FAKE_STT_KEY }, {}, async ({ fake, transcribe }) => {
    const audio = toneWav(5, 440);
    const result = await transcribe(audio);
    assert.deepEqual(result, { ok: true, text: 'tone of 440 hertz' });
    assert.equal(fake.calls.length, 1);
    const call = fake.calls[0]!;
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/v1/audio/transcriptions');
    assert.match(call.contentType ?? '', /^multipart\/form-data; boundary=/);
    assert.equal(call.authorization, `Bearer ${FAKE_STT_KEY}`);
    assert.equal(call.fields.model, 'test-transcribe-model');
    assert.equal(call.fields.response_format, 'json');
    assert.equal(call.fields.language, undefined);
    assert.equal(call.file?.fieldName, 'file');
    assert.equal(call.file?.contentType, 'audio/wav');
    assert.deepEqual(call.file?.wav, { riff: true, sampleRate: 16_000, channels: 1, bitsPerSample: 16, pcmBytes: 160_000 });
    assert.deepEqual(Buffer.from(call.file!.data!), Buffer.from(audio));
  });
});

test('#26 language and prompt hints are sent when configured and absent otherwise', async () => {
  await withFake({}, { language: 'en', prompt: 'Bob, Friday, vendor' }, async ({ fake, transcribe }) => {
    assert.equal((await transcribe()).ok, true);
    assert.equal(fake.calls[0]!.fields.language, 'en');
    assert.equal(fake.calls[0]!.fields.prompt, 'Bob, Friday, vendor');
  });
  await withFake({}, {}, async ({ fake, transcribe }) => {
    await transcribe();
    assert.equal(fake.calls[0]!.fields.prompt, undefined);
  });
});

test('#26 the transcript is NFC-normalized, trimmed and capped', async () => {
  await withFake({}, {}, async ({ fake, transcribe }) => {
    fake.behaviors.push({ kind: 'ok', text: '  \n Café plan \t' });
    assert.deepEqual(await transcribe(), { ok: true, text: 'Café plan' });
    fake.behaviors.push({ kind: 'ok', text: 'a'.repeat(MAX_TRANSCRIPT_CHARS + 500) });
    const capped = await transcribe();
    assert.ok(capped.ok && Array.from(capped.text).length === MAX_TRANSCRIPT_CHARS);
    // Cutting by code points never splits a surrogate pair.
    fake.behaviors.push({ kind: 'ok', text: '\u{1F600}'.repeat(MAX_TRANSCRIPT_CHARS + 1) });
    const emoji = await transcribe();
    assert.ok(emoji.ok && Array.from(emoji.text).length === MAX_TRANSCRIPT_CHARS && emoji.text.isWellFormed());
    fake.behaviors.push({ kind: 'ok', text: '   ' });
    assert.deepEqual(await transcribe(), { ok: true, text: '' });
  });
});

test('#26 provider statuses map to stable codes', async () => {
  const cases: [number, string][] = [
    [400, STT_ERROR.REJECTED],
    [413, STT_ERROR.REJECTED],
    [415, STT_ERROR.REJECTED],
    [422, STT_ERROR.REJECTED],
    [401, STT_ERROR.AUTH],
    [403, STT_ERROR.AUTH],
    [429, STT_ERROR.RATE_LIMITED],
    [404, STT_ERROR.UNAVAILABLE],
    [408, STT_ERROR.UNAVAILABLE],
    [500, STT_ERROR.UNAVAILABLE],
    [502, STT_ERROR.UNAVAILABLE],
    [503, STT_ERROR.UNAVAILABLE],
    [302, STT_ERROR.UNAVAILABLE],
  ];
  await withFake({}, { retryDelayMs: 1 }, async ({ fake, transcribe }) => {
    for (const [status, errorCode] of cases) {
      fake.calls.length = 0;
      // Enough scripted answers for the one retry that a transient status may trigger.
      fake.behaviors.push({ kind: 'status', status }, { kind: 'status', status });
      assert.deepEqual(await transcribe(), { ok: false, errorCode }, `status ${status}`);
      fake.behaviors.length = 0;
    }
  });
});

test('#26 a rejected request, a rate limit and an auth failure are never retried', async () => {
  await withFake({}, {}, async ({ fake, transcribe }) => {
    for (const status of [400, 401, 403, 413, 422, 429]) {
      fake.calls.length = 0;
      fake.behaviors.push({ kind: 'status', status }, { kind: 'ok' });
      assert.equal((await transcribe()).ok, false);
      assert.equal(fake.calls.length, 1, `status ${status} is sent once`);
      fake.behaviors.length = 0;
    }
  });
});

test('#26 one retry after a transient 503 or a dropped connection, never more', async () => {
  await withFake({}, {}, async ({ fake, transcribe }) => {
    fake.behaviors.push({ kind: 'status', status: 503 }, { kind: 'ok', text: 'second try' });
    assert.deepEqual(await transcribe(), { ok: true, text: 'second try' });
    assert.equal(fake.calls.length, 2);

    fake.calls.length = 0;
    fake.behaviors.push({ kind: 'drop' }, { kind: 'ok', text: 'after the drop' });
    assert.deepEqual(await transcribe(), { ok: true, text: 'after the drop' });
    assert.equal(fake.calls.length, 2);

    fake.calls.length = 0;
    fake.behaviors.push({ kind: 'drop' }, { kind: 'drop' }, { kind: 'ok' });
    assert.deepEqual(await transcribe(), { ok: false, errorCode: STT_ERROR.UNAVAILABLE });
    assert.equal(fake.calls.length, 2, 'at most one retry');
  });
});

test('#26 no retry when less than a second of the budget is left', async () => {
  await withFake({}, { timeoutMs: 900 }, async ({ fake, transcribe }) => {
    fake.behaviors.push({ kind: 'drop' }, { kind: 'ok' });
    assert.deepEqual(await transcribe(), { ok: false, errorCode: STT_ERROR.UNAVAILABLE });
    assert.equal(fake.calls.length, 1);
  });
});

test('#26 a dropped connection maps to UNAVAILABLE', async () => {
  await withFake({}, { timeoutMs: 800 }, async ({ fake, transcribe }) => {
    fake.behaviors.push({ kind: 'drop' });
    assert.deepEqual(await transcribe(), { ok: false, errorCode: STT_ERROR.UNAVAILABLE });
  });
});

test('#26 a provider that never answers times out as UNAVAILABLE, without a retry', async () => {
  await withFake({}, { timeoutMs: 300 }, async ({ fake, lines, transcribe }) => {
    fake.behaviors.push({ kind: 'hang' }, { kind: 'ok' });
    const started = Date.now();
    assert.deepEqual(await transcribe(), { ok: false, errorCode: STT_ERROR.UNAVAILABLE });
    assert.ok(Date.now() - started < 2000);
    assert.equal(fake.calls.length, 1);
    assert.ok(lines.some((line) => line.includes('"outcome":"timeout"')));
  });
});

test('#26 an unreadable 2xx body maps to UNAVAILABLE', async () => {
  await withFake({}, {}, async ({ fake, transcribe }) => {
    for (const kind of ['garbage', 'no-text', 'huge'] as const) {
      fake.calls.length = 0;
      fake.behaviors.push({ kind });
      assert.deepEqual(await transcribe(), { ok: false, errorCode: STT_ERROR.UNAVAILABLE }, kind);
      assert.equal(fake.calls.length, 1, `${kind} is not retried`);
    }
  });
});

test('#26 wrong key against a keyed fake is AUTH, and the self-hosted case works without a key', async () => {
  await withFake({ apiKey: FAKE_STT_KEY }, { apiKey: 'stt_other_test_key_0000' }, async ({ transcribe }) => {
    assert.deepEqual(await transcribe(), { ok: false, errorCode: STT_ERROR.AUTH });
  });
  await withFake({}, { apiKey: undefined }, async ({ fake, transcribe }) => {
    assert.equal((await transcribe()).ok, true);
    assert.equal(fake.calls[0]!.authorization, undefined, 'no Authorization header without a key');
  });
});

test('#26 oversized or malformed audio is rejected before any network call', async () => {
  await withFake({}, {}, async ({ fake, lines, transcribe }) => {
    const atLimit = await transcribe(buildWav(MAX_PCM_BYTES));
    assert.equal(atLimit.ok, true, 'exactly 480000 PCM bytes is accepted');
    assert.equal(fake.calls.length, 1);

    assert.deepEqual(await transcribe(buildWav(MAX_PCM_BYTES + 2)), { ok: false, errorCode: STT_ERROR.AUDIO_TOO_LARGE });
    assert.deepEqual(await transcribe(new Uint8Array(2_000_000)), { ok: false, errorCode: STT_ERROR.AUDIO_TOO_LARGE });
    assert.deepEqual(await transcribe(new Uint8Array(100)), { ok: false, errorCode: STT_ERROR.INVALID_AUDIO });
    assert.deepEqual(await transcribe(buildWav(0)), { ok: false, errorCode: STT_ERROR.INVALID_AUDIO });
    const stereo = buildWav(3200);
    new DataView(stereo.buffer).setUint16(22, 2, true);
    assert.deepEqual(await transcribe(stereo), { ok: false, errorCode: STT_ERROR.INVALID_AUDIO });
    assert.equal(fake.calls.length, 1, 'nothing after the first call reached the provider');
    assert.ok(lines.some((line) => line.includes('stt.rejected_before_call')));
  });
});

test('#26 the request is refused for a mime type other than audio/wav', async () => {
  const fake = await startFakeStt();
  try {
    const transcriber = createWhisperTranscriber({ apiBaseUrl: fake.baseUrl, model: 'm', timeoutMs: 1000, logger: captureLogger().logger });
    const result = await transcriber.transcribe({ audio: toneWav(1), mimeType: 'audio/mpeg' as never });
    assert.deepEqual(result, { ok: false, errorCode: STT_ERROR.INVALID_AUDIO });
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.close();
  }
});

test('#26 base URL rules: https, or http only on loopback, no credentials, query or fragment', () => {
  assert.equal(checkedSttBaseUrl('https://api.openai.com').base, 'https://api.openai.com');
  assert.equal(checkedSttBaseUrl(DEFAULT_STT_BASE_URL).base, 'https://api.openai.com');
  assert.equal(checkedSttBaseUrl('https://stt.example.org/openai/').base, 'https://stt.example.org/openai');
  assert.equal(checkedSttBaseUrl('https://stt.example.org/v1').base, 'https://stt.example.org');
  assert.equal(checkedSttBaseUrl('https://stt.example.org/v1/audio/transcriptions').base, 'https://stt.example.org');
  assert.equal(checkedSttBaseUrl('http://127.0.0.1:9000').loopback, true);
  assert.equal(checkedSttBaseUrl('http://localhost:9000/').base, 'http://localhost:9000');
  assert.equal(checkedSttBaseUrl('http://[::1]:9000').loopback, true);
  assert.equal(checkedSttBaseUrl('http://whisper.localhost:9000').loopback, true);
  for (const bad of [
    'http://stt.example.org',
    'http://10.0.0.5:9000',
    'http://127.0.0.1.example.org',
    'ftp://stt.example.org',
    'stt.example.org',
    '',
    'https://user:pass@stt.example.org',
    'https://stt.example.org/?key=1',
    'https://stt.example.org/#x',
  ]) {
    assert.throws(() => checkedSttBaseUrl(bad), RangeError, bad);
  }
});

test('#26 the factory refuses unsafe or incomplete configuration', () => {
  const { logger } = captureLogger();
  const base = { apiBaseUrl: 'http://127.0.0.1:9', model: 'm', timeoutMs: 1000, logger };
  assert.doesNotThrow(() => createWhisperTranscriber(base));
  assert.throws(() => createWhisperTranscriber({ ...base, apiBaseUrl: 'http://stt.example.org' }), RangeError);
  assert.throws(() => createWhisperTranscriber({ ...base, model: '  ' }), RangeError);
  assert.throws(() => createWhisperTranscriber({ ...base, timeoutMs: 0 }), RangeError);
  assert.throws(() => createWhisperTranscriber({ ...base, language: 'English' }), RangeError);
  assert.throws(() => createWhisperTranscriber({ ...base, prompt: 'x'.repeat(1001) }), RangeError);
  assert.throws(() => createWhisperTranscriber({ ...base, apiBaseUrl: DEFAULT_STT_BASE_URL }), /STT_API_KEY/);
  assert.doesNotThrow(() => createWhisperTranscriber({ ...base, apiBaseUrl: DEFAULT_STT_BASE_URL, apiKey: FAKE_STT_KEY }));
});

test('#26 a redirect is not followed, so the key never goes to another host', async () => {
  const target = await startFakeStt();
  const origin = await startFakeStt();
  try {
    const { logger } = captureLogger();
    const transcriber = createWhisperTranscriber({ apiBaseUrl: origin.baseUrl, apiKey: FAKE_STT_KEY, model: 'm', timeoutMs: 2000, logger });
    origin.behaviors.push({ kind: 'status', status: 307, headers: { location: `${target.baseUrl}/v1/audio/transcriptions` } });
    assert.deepEqual(await transcriber.transcribe({ audio: toneWav(1), mimeType: 'audio/wav' }), { ok: false, errorCode: STT_ERROR.UNAVAILABLE });
    assert.equal(origin.calls.length, 1);
    assert.equal(target.calls.length, 0);
  } finally {
    await target.close();
    await origin.close();
  }
});

test('#26 no audio, transcript, prompt or key reaches the logs', async () => {
  const secretWords = 'zebra quartz paperclip';
  const promptWords = 'marmalade xylophone';
  await withFake({}, { prompt: promptWords }, async ({ fake, lines, transcribe }) => {
    fake.behaviors.push({ kind: 'ok', text: secretWords });
    assert.equal((await transcribe(toneWav(2))).ok, true);
    fake.behaviors.push({ kind: 'status', status: 500, body: { error: { message: `bad ${secretWords}` } } }, { kind: 'status', status: 429 });
    assert.equal((await transcribe()).ok, false);
    fake.behaviors.push({ kind: 'garbage' });
    assert.equal((await transcribe()).ok, false);
    fake.behaviors.push({ kind: 'drop' }, { kind: 'drop' });
    assert.equal((await transcribe()).ok, false);
    assert.equal((await transcribe(buildWav(MAX_PCM_BYTES + 2))).ok, false);

    const logs = lines.join('\n');
    assert.ok(lines.length >= 5, 'events are logged');
    for (const forbidden of [secretWords, 'zebra', promptWords, FAKE_STT_KEY, 'Bearer', 'RIFF', 'test-transcribe-model']) {
      assert.ok(!logs.includes(forbidden), `logs must not contain ${forbidden}`);
    }
    assert.match(logs, /"audioBytes":\d+/);
    assert.match(logs, /"transcriptChars":22/);
    assert.match(logs, /"errorCode":"STT_RATE_LIMITED"/);
  });
});

test('#26 the fake keeps no audio unless a test asks for it', async () => {
  await withFake({}, {}, async ({ fake, transcribe }) => {
    await transcribe();
    assert.equal(fake.calls[0]!.file?.data, null);
    assert.equal(fake.calls[0]!.file?.bytes, 44 + 32_000);
  });
});
