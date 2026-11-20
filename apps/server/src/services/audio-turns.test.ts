import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { MAX_PCM_BYTES } from '../../../../src/agsemo/packs/work/index.ts';
import { createLogger } from '../log.ts';
import { call, createFlow, startFlowServer, wavBase64 } from './work-flow.testkit.ts';

function expectCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof ApiError && error.code === code;
}

function setup() {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const request = (audioBase64: string, itemId = item.id) => ({ itemId, mimeType: 'audio/wav' as const, audioBase64 });
  return { flow, owner, item, request };
}

test('with no transcriber configured the answer is 503, the audio is discarded and never logged', async () => {
  const { flow, owner, request } = setup();
  const audio = wavBase64(32_000);
  await assert.rejects(flow.proposals.createAudioTurn(owner.auth, request(audio)), (error: unknown) => {
    return error instanceof ApiError && error.code === 'SERVICE_UNAVAILABLE' && error.status === 503;
  });
  const received = flow.fakes.transcriber.calls[0]!.audio;
  assert.ok(received.every((byte) => byte === 0), 'the buffer is wiped once the request is over');
  assert.ok(!flow.logs.join('\n').includes(audio.slice(0, 40)));
  assert.equal(flow.count('audio_buffers'), 0);
  assert.equal(flow.count('proposals'), 0);
  flow.close();
});

test('the size limit is 480000 PCM bytes plus a WAV header', async () => {
  const { flow, owner, request } = setup();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: 'Reply received' });

  const atLimit = await flow.proposals.createAudioTurn(owner.auth, request(wavBase64(MAX_PCM_BYTES)));
  assert.equal(atLimit.transcript, 'Reply received');
  assert.equal(flow.fakes.transcriber.calls.length, 1);

  await assert.rejects(flow.proposals.createAudioTurn(owner.auth, request(wavBase64(MAX_PCM_BYTES + 2))), expectCode('PAYLOAD_TOO_LARGE'));
  // Not even valid base64: only the length check, which runs before any decoding or alphabet check, answers 413.
  await assert.rejects(
    flow.proposals.createAudioTurn(owner.auth, request('!'.repeat(700_000))),
    expectCode('PAYLOAD_TOO_LARGE'),
    'rejected from the base64 length, before decoding',
  );
  assert.equal(flow.fakes.transcriber.calls.length, 1, 'oversized audio never reaches the provider');
  flow.close();
});

test('audio must be well-formed base64 of a 16 kHz mono 16-bit WAV', async () => {
  const { flow, owner, request } = setup();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: 'x' });
  await assert.rejects(flow.proposals.createAudioTurn(owner.auth, request('not base64!!')), expectCode('BAD_REQUEST'));
  await assert.rejects(flow.proposals.createAudioTurn(owner.auth, request('')), expectCode('BAD_REQUEST'));
  await assert.rejects(
    flow.proposals.createAudioTurn(owner.auth, request(Buffer.from('this is not a wav file').toString('base64'))),
    expectCode('VALIDATION_FAILED'),
  );
  await assert.rejects(
    flow.proposals.createAudioTurn(owner.auth, { itemId: 'x', mimeType: 'audio/mpeg', audioBase64: 'AAAA' } as never),
    expectCode('BAD_REQUEST'),
  );
  assert.equal(flow.fakes.transcriber.calls.length, 0);
  flow.close();
});

test('audio of another principal item is NOT_FOUND and reaches no provider', async () => {
  const { flow, item, request } = setup();
  const stranger = flow.addUser();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: 'x' });
  await assert.rejects(flow.proposals.createAudioTurn(stranger.auth, request(wavBase64(3200), item.id)), expectCode('NOT_FOUND'));
  assert.equal(flow.fakes.transcriber.calls.length, 0);
  flow.close();
});

test('P0-02 without consent there is no transcription and no planner call', async () => {
  const { flow, owner, request } = setup();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: 'x' });
  flow.consent.revoke(owner.telegramUserId);
  await assert.rejects(flow.proposals.createAudioTurn(owner.auth, request(wavBase64(3200))), expectCode('CONSENT_REQUIRED'));
  await assert.rejects(
    flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: request('').itemId, text: 'Reply hi' }),
    expectCode('CONSENT_REQUIRED'),
  );
  assert.equal(flow.fakes.transcriber.calls.length, 0);
  assert.equal(flow.fakes.planner.calls.length, 0);
  flow.close();
});

test('a transcript becomes a text turn: a question without a planner, a proposal with one', async () => {
  const { flow, owner, item, request } = setup();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: '  Reply I can send it at four.  ' });
  const asked = await flow.proposals.createAudioTurn(owner.auth, request(wavBase64(3200)));
  assert.equal(asked.transcript, 'Reply I can send it at four.');
  assert.equal(asked.result.status, 'NEEDS_CLARIFICATION');

  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  flow.fakes.planner.handler = () => ({
    ok: true,
    plan: {
      steps: [{ type: 'telegram.reply', targetRef: ref, text: 'I can send it at four.' }],
      evidenceRefs: ['ev_1'],
      ambiguityFlags: [],
      needsClarification: false,
    },
  });
  const drafted = await flow.proposals.createAudioTurn(owner.auth, request(wavBase64(3200)));
  assert.equal(drafted.result.status, 'PROPOSAL');
  assert.equal(flow.fakes.planner.calls[0]!.userIntent, 'Reply I can send it at four.');
  assert.equal(flow.fakes.notionCalls.length + flow.fakes.telegramCalls.length, 0);
  flow.close();
});

test('an empty transcript and a provider failure are answered without a proposal', async () => {
  const { flow, owner, request } = setup();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: '   ' });
  const silent = await flow.proposals.createAudioTurn(owner.auth, request(wavBase64(3200)));
  assert.equal(silent.transcript, null);
  assert.equal(silent.result.status, 'NEEDS_CLARIFICATION');
  flow.fakes.transcriber.handler = () => ({ ok: false, errorCode: 'STT_500' });
  await assert.rejects(flow.proposals.createAudioTurn(owner.auth, request(wavBase64(3200))), expectCode('PROVIDER_UNAVAILABLE'));
  assert.equal(flow.count('proposals'), 0);
  flow.close();
});

test('the transcript is not written to the logs or the database', async () => {
  const { flow, owner, request } = setup();
  flow.fakes.transcriber.handler = () => ({ ok: true, text: 'zq-spoken-secret phrase' });
  await flow.proposals.createAudioTurn(owner.auth, request(wavBase64(3200)));
  assert.ok(!flow.logs.join('\n').includes('zq-spoken-secret'));
  const dump = flow.db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE evidence_json LIKE ? OR summary LIKE ?').get('%zq-spoken%', '%zq-spoken%') as { n: number };
  assert.equal(dump.n, 0);
  flow.close();
});

const PHRASE = 'zq-voice-phrase-7731';

/** Every shape the uploaded audio could take in a log line: base64 pieces, a run of sample bytes in decimal, hex and text. */
function audioProbes(audioBase64: string): string[] {
  const wav = Buffer.from(audioBase64, 'base64');
  const run = wav.subarray(44, 44 + 64);
  const probes = new Set<string>([audioBase64, audioBase64.slice(-40)]);
  for (const offset of [0, 100, 1000, 20_000]) {
    if (audioBase64.length >= offset + 40) probes.add(audioBase64.slice(offset, offset + 40));
  }
  if (run.length === 64) {
    probes.add(Array.from(run).join(','));
    probes.add(JSON.stringify(Array.from(run.subarray(0, 16))).slice(1, -1));
    probes.add(run.toString('hex'));
    probes.add(JSON.stringify(run.toString('latin1')).slice(1, -1));
  }
  return [...probes];
}

test('P0-12 the audio turn never logs the audio or the transcript, on success or on any error path', async () => {
  const flow = createFlow();
  const server = await startFlowServer(flow);
  try {
    const owner = flow.addUser();
    const item = flow.addItem(owner);
    const stranger = flow.addUser();
    const sent: string[] = [];
    const post = async (audioBase64: string, token = owner.token) => {
      sent.push(audioBase64);
      return call(server, 'POST', '/v1/audio-turns', { token, body: { itemId: item.id, mimeType: 'audio/wav', audioBase64 } });
    };
    const good = wavBase64(32_000);
    const statuses: number[] = [];

    // No transcriber configured.
    flow.fakes.transcriber.handler = null;
    statuses.push((await post(good)).status);

    // Success with a transcript, and with a silent one.
    flow.fakes.transcriber.handler = () => ({ ok: true, text: `  ${PHRASE} please  ` });
    const ok = await post(good);
    assert.equal(ok.body.transcript, `${PHRASE} please`, 'the transcript goes to the caller, not to the log');
    statuses.push(ok.status);
    flow.fakes.transcriber.handler = () => ({ ok: true, text: '   ' });
    statuses.push((await post(good)).status);

    // Provider failure, with an error code and with a thrown error.
    flow.fakes.transcriber.handler = () => ({ ok: false, errorCode: 'STT_500' });
    statuses.push((await post(good)).status);
    flow.fakes.transcriber.handler = () => {
      throw new Error('upstream exploded');
    };
    statuses.push((await post(good)).status);
    flow.fakes.transcriber.handler = () => ({ ok: true, text: PHRASE });

    // Bad input: not a WAV, a corrupted base64 alphabet, too many PCM bytes, over the HTTP body limit, not the caller's item.
    statuses.push((await post(Buffer.concat([Buffer.from('this is not a wav file, '), Buffer.alloc(3000, 7)]).toString('base64'))).status);
    statuses.push((await post(`${good.slice(0, -1)}!`)).status);
    statuses.push((await post(wavBase64(480_002))).status);
    // The server answers 413 and closes the connection while the client is still sending, so the client may see a reset instead.
    statuses.push((await post(wavBase64(900_000)).then((reply) => reply.status, (error: unknown) => {
      const code = String((error as { cause?: { code?: unknown } }).cause?.code ?? (error as { code?: unknown }).code);
      assert.match(code, /^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/, 'a rejected upload must be a connection reset, not another failure');
      return 413;
    })));
    statuses.push((await post(good, stranger.token)).status);

    // No consent: revoking ends the session (401 over HTTP), and the service itself refuses a stale caller.
    flow.consent.revoke(owner.telegramUserId);
    statuses.push((await post(good)).status);
    sent.push(good);
    await assert.rejects(
      flow.proposals.createAudioTurn(owner.auth, { itemId: item.id, mimeType: 'audio/wav', audioBase64: good }),
      expectCode('CONSENT_REQUIRED'),
    );

    assert.deepEqual(statuses, [503, 200, 200, 502, 500, 422, 400, 413, 413, 404, 401]);
    assert.equal(flow.fakes.transcriber.calls.length, 5, 'only the requests that passed every check reached the provider');

    // The capture records every field before redaction, so it is stricter than the stdout logger.
    assert.ok(flow.logs.length >= statuses.length, 'every request is logged');
    assert.ok(flow.logs.some((line) => line.includes('audio_turn.transcription_failed')), 'the failure path was exercised');
    assert.ok(flow.logs.some((line) => line.includes('http.unhandled')), 'the thrown-error path was exercised');
    const all = flow.logs.join('\n');
    for (const audio of new Set(sent)) {
      for (const probe of audioProbes(audio)) assert.ok(!all.includes(probe), `a log line holds audio (${probe.length} chars)`);
    }
    assert.ok(!all.includes(PHRASE), 'the transcript is not logged');
    assert.ok(!/[A-Za-z0-9+/]{80,}/.test(all), 'no long base64-like run in any log line');
    assert.ok(!/(?:\d+,){16}/.test(all), 'no run of numbers that could be samples');
  } finally {
    await server.close();
    flow.close();
  }
});

test('the app logger replaces audio, bytes and transcripts whatever the field is called', () => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', clock: { now: () => new Date(0), nowMs: () => 0 }, write: (line) => lines.push(line) });
  const audioBase64 = wavBase64(3200);
  const bytes = Buffer.from(audioBase64, 'base64');
  logger.warn('audio_turn.example', {
    audioBase64,
    audio: bytes,
    pcm: new Uint8Array(bytes),
    transcript: PHRASE,
    nested: { audioBase64, text: PHRASE },
    errorCode: 'STT_500',
    audioBytes: bytes.byteLength,
  });
  const out = lines.join('\n');
  assert.ok(!out.includes(audioBase64.slice(0, 40)));
  assert.ok(!out.includes(PHRASE));
  assert.ok(!/(?:\d+,){16}/.test(out));
  assert.match(out, /STT_500/, 'scalar diagnostics stay visible');
  assert.match(out, /"audioBytes":\d+/, 'a byte count stays visible');
});
