import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { ReceiptDto } from '../../../../contracts/api.types.ts';
import type { AppDeps } from '../app.ts';
import { createRequestHandler } from '../http/server.ts';
import { silentLogger } from '../log.ts';
import type { AuthContext } from '../services/index.ts';
import { createReceiptService } from '../services/receipts.ts';
import { createOutboxWorker } from '../worker/outbox.ts';
import { createFakeAdapters, createHarness, seedConfirmedProposal, seedPrincipal } from '../worker/test-support.ts';

async function start() {
  const harness = createHarness();
  const adapters = createFakeAdapters();
  const worker = createOutboxWorker({ ...harness.deps, telegram: adapters.telegram, notion: adapters.notion });
  const receipts = createReceiptService(harness.deps);
  const owner = seedPrincipal(harness.db, harness.clock, '1001');
  const stranger = seedPrincipal(harness.db, harness.clock, '1002');
  const sessions = new Map<string, AuthContext>([
    ['owner-token', { principal: { id: owner, workspaceId: 'ws-1', scopes: ['receipt:read'] }, sessionId: 's1', expiresAt: '2026-12-01T00:00:00.000Z' }],
    ['stranger-token', { principal: { id: stranger, workspaceId: 'ws-1', scopes: ['receipt:read'] }, sessionId: 's2', expiresAt: '2026-12-01T00:00:00.000Z' }],
  ]);
  const deps = { services: { receipts } } as unknown as AppDeps;
  const { receiptRoutes } = await import('./receipts.ts');
  const handler = createRequestHandler({
    routes: receiptRoutes(deps),
    allowedOrigins: [],
    authenticate: (token) => sessions.get(token) ?? null,
    defaultBodyLimit: 1024,
    clock: harness.clock,
    logger: silentLogger,
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    harness,
    worker,
    owner,
    baseUrl,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('GET /v1/receipts/:id returns the receipt to its owner after a worker run and needs a session', async () => {
  const t = await start();
  try {
    const seeded = seedConfirmedProposal(t.harness.db, t.harness.clock, { ownerId: t.owner });
    const url = `${t.baseUrl}/v1/receipts/${seeded.proposalId}`;
    const headers = { Authorization: 'Bearer owner-token' };

    const pending = (await (await fetch(url, { headers })).json()) as ReceiptDto;
    assert.equal(pending.outcome, 'PENDING');

    await t.worker.runOnce();

    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    const body = (await res.json()) as ReceiptDto;
    assert.equal(body.outcome, 'SUCCEEDED');
    assert.equal(body.steps.length, 2);
    assert.equal(body.steps[0].providerRef, 'notion-page-1');
    assert.equal(body.steps[1].providerRef, '777');

    const etag = res.headers.get('etag');
    assert.equal(etag, `"${body.version}"`);
    const cached = await fetch(url, { headers: { ...headers, 'If-None-Match': etag! } });
    assert.equal(cached.status, 304);

    assert.equal((await fetch(url)).status, 401);
    const foreign = await fetch(url, { headers: { Authorization: 'Bearer stranger-token' } });
    assert.equal(foreign.status, 404);
    assert.equal(((await foreign.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');
    const unknown = await fetch(`${t.baseUrl}/v1/receipts/unknown-id`, { headers });
    assert.equal(unknown.status, 404);
  } finally {
    await t.close();
  }
});
