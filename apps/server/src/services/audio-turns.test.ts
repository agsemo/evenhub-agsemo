import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { MAX_PCM_BYTES } from '../../../../src/agsemo/packs/work/index.ts';
import { createFlow, wavBase64 } from './work-flow.testkit.ts';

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
