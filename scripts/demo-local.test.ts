import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEMO, HELP, instructions, startDemo } from './demo-local.ts';

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
}

test('the local demo runs the loop from the prompt against its own fakes', async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const health = await fetch(`${demo.baseUrl}/healthz`);
    assert.equal(health.status, 200);

    await demo.run('start');
    await demo.run('agree');
    const glasses = await demo.run('glasses');
    const code = /pairing code: (\S+)/.exec(glasses[0]!)?.[1];
    assert.ok(code !== undefined);
    await demo.run(`pair ${code}`);
    await settle();
    assert.match((await demo.run('poll'))[0]!, /READY, device token received/);
    await demo.run('handoff Send the launch checklist to the team');
    await settle();
    assert.match((await demo.run('inbox'))[0]!, /launch checklist/);

    const drafted = await demo.run('draft');
    assert.match(drafted[0]!, /nothing has been sent yet/);
    assert.equal(demo.notion.created.length, 0);
    await demo.run('confirm');
    for (let i = 0; i < 40 && demo.notion.created.length === 0; i += 1) await settle();
    await settle();
    assert.equal(demo.notion.created.length, 1);
    const status = await demo.run('status');
    assert.ok(status.some((line) => line.includes('receipt: SUCCEEDED')), status.join('\n'));
    assert.ok(demo.drain().some((line) => line.startsWith('[notion] page created')));
  } finally {
    await demo.close();
  }
});

test('the demo reports mistakes instead of throwing and prints how to start', async () => {
  const demo = await startDemo({ port: 0 });
  try {
    assert.deepEqual(await demo.run('inbox'), ['pair first: glasses, pair CODE, poll']);
    assert.match((await demo.run('nonsense'))[0]!, /unknown command/);
    assert.deepEqual(await demo.run('help'), HELP);
    const text = instructions(demo.baseUrl).join('\n');
    assert.ok(text.includes('AGSEMO_API_BASE='));
    assert.ok(text.includes(DEMO.origins[0]));
  } finally {
    await demo.close();
  }
});

test('the local demo refuses to listen on anything but a loopback address', async () => {
  for (const host of ['0.0.0.0', '192.168.1.20', '::', 'example.test']) {
    await assert.rejects(startDemo({ port: 0, host }), /loopback/, host);
  }
});
