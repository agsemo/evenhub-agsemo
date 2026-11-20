// In-memory stand-ins for the Even Hub bridge and the agsemo server, used by the tests. Not bundled.

import { evenHubEventFromJson } from '@evenrealities/even_hub_sdk';
import type { EvenHubEvent } from '@evenrealities/even_hub_sdk';
import type {
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk';
import type { ItemDetailResponse, ProposalDto, ReceiptDto } from '../../../contracts/api.types.ts';
import type { RuntimeBridge } from './runtime.ts';
import type { MicBridge } from './mic.ts';
import type { StorageBridge } from './storage.ts';
import { detail, inbox, inboxItem, proposal, receipt } from './testkit.ts';

type Page = CreateStartUpPageContainer | RebuildPageContainer;

export interface BridgeCall {
  method: string;
  detail?: unknown;
}

/** Records what reaches the glasses and keeps the text currently shown. */
export class FakeBridge implements RuntimeBridge, StorageBridge, MicBridge {
  calls: BridgeCall[] = [];
  storage = new Map<string, string>();
  texts = new Map<string, string>();
  list: string[] = [];
  capture: { id: number; name: string; kind: 'text' | 'list'; itemCount: number } | null = null;
  rebuildResult = true;
  createResult = 0;
  micOpen = false;
  /** When set, rebuildPageContainer waits for it, to look at the state during a rebuild. */
  rebuildGate: Promise<void> | null = null;

  private load(page: Page): void {
    this.texts = new Map();
    this.list = [];
    this.capture = null;
    for (const t of page.textObject ?? []) {
      this.texts.set(t.containerName ?? '', t.content ?? '');
      if (t.isEventCapture === 1) this.capture = { id: t.containerID ?? 0, name: t.containerName ?? '', kind: 'text', itemCount: 0 };
    }
    for (const l of page.listObject ?? []) {
      this.list = [...(l.itemContainer?.itemName ?? [])];
      if (l.isEventCapture === 1) {
        this.capture = { id: l.containerID ?? 0, name: l.containerName ?? '', kind: 'list', itemCount: this.list.length };
      }
    }
  }

  async createStartUpPageContainer(page: CreateStartUpPageContainer): Promise<number> {
    this.calls.push({ method: 'create', detail: page });
    if (this.createResult === 0) this.load(page);
    return this.createResult;
  }

  async rebuildPageContainer(page: RebuildPageContainer): Promise<boolean> {
    this.calls.push({ method: 'rebuild', detail: page });
    if (this.rebuildGate !== null) await this.rebuildGate;
    if (!this.rebuildResult) return false;
    this.load(page);
    return true;
  }

  async textContainerUpgrade(upgrade: TextContainerUpgrade): Promise<boolean> {
    this.calls.push({ method: 'upgrade', detail: upgrade });
    this.texts.set(upgrade.containerName ?? '', upgrade.content ?? '');
    return true;
  }

  async shutDownPageContainer(mode: number): Promise<boolean> {
    this.calls.push({ method: 'shutdown', detail: mode });
    return true;
  }

  async setLocalStorage(key: string, value: string): Promise<boolean> {
    this.storage.set(key, value);
    return true;
  }

  async getLocalStorage(key: string): Promise<string> {
    return this.storage.get(key) ?? '';
  }

  async audioControl(isOpen: boolean, source?: string): Promise<boolean> {
    this.calls.push({ method: isOpen ? 'mic_on' : 'mic_off', detail: source });
    this.micOpen = isOpen;
    return true;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** Everything the glasses show right now, one string. */
  screenText(): string {
    return [...this.texts.values(), ...this.list].join('\n');
  }

  body(): string {
    return [...this.texts.entries()].find(([name]) => name.startsWith('body'))?.[1] ?? '';
  }

  footer(): string {
    return [...this.texts.entries()].find(([name]) => name.startsWith('ftr'))?.[1] ?? '';
  }

  header(): string {
    return [...this.texts.entries()].find(([name]) => name.startsWith('hdr'))?.[1] ?? '';
  }

  // Events as the host delivers them, addressed to the container that is on screen.
  click(): EvenHubEvent {
    return evenHubEventFromJson({ type: 'sysEvent', jsonData: { eventSource: 1 } });
  }

  listClick(index: number): EvenHubEvent {
    const c = this.capture!;
    return evenHubEventFromJson({
      type: 'listEvent',
      jsonData: { containerID: c.id, containerName: c.name, ...(index === 0 ? {} : { currentSelectItemIndex: index }) },
    });
  }

  scroll(direction: 'up' | 'down'): EvenHubEvent {
    const c = this.capture!;
    return evenHubEventFromJson({
      type: 'textEvent',
      jsonData: { containerID: c.id, containerName: c.name, eventType: direction === 'up' ? 1 : 2 },
    });
  }

  /** A scroll that still carries the names of a container from an earlier page. */
  scrollOn(container: { id: number; name: string }, direction: 'up' | 'down'): EvenHubEvent {
    return evenHubEventFromJson({
      type: 'textEvent',
      jsonData: { containerID: container.id, containerName: container.name, eventType: direction === 'up' ? 1 : 2 },
    });
  }

  sys(eventType: number): EvenHubEvent {
    return evenHubEventFromJson({ type: 'sysEvent', jsonData: { eventType, eventSource: 1 } });
  }

  audio(bytes: number): EvenHubEvent {
    return evenHubEventFromJson({ type: 'audioEvent', jsonData: { audioPcm: new Array(bytes).fill(7) } });
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface FakeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

export class FakeServer {
  requests: FakeRequest[] = [];
  deviceToken = 'dev_token_for_tests_only';
  pollSecret = 'poll_secret_for_tests_only';
  pairingReady = false;
  itemDetail: ItemDetailResponse = detail();
  inboxVersion = 'v1';
  hasActiveProposal = false;
  nextProposal: ProposalDto = proposal();
  proposalNow: ProposalDto = proposal();
  nextReceipt: ReceiptDto = receipt('SUCCEEDED', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'SUCCEEDED']]);
  confirmed: Array<Record<string, unknown>> = [];
  audioTurns: Array<{ itemId: unknown; mimeType: unknown; audioBase64: string }> = [];
  audioStatus: 'ok' | 'not_configured' = 'ok';
  rejectToken = false;
  /** Bodies of POST /v1/turns, in order. */
  turns: Array<Record<string, unknown>> = [];
  /** What an AI draft turn answers: a proposal, DRAFT_FAILED, or the daily limit error. */
  aiDraftResult: 'ok' | 'failed' | 'rate_limited' = 'ok';
  /** When true, a turn without the explicit "no due date" is answered with a due question. */
  dueQuestion = false;

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const request: FakeRequest = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    this.requests.push(request);
    return this.route(request);
  }) as typeof fetch;

  private json(body: unknown, status = 200, etag?: string): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...(etag === undefined ? {} : { ETag: `"${etag}"` }) },
    });
  }

  private error(status: number, code: string): Response {
    return this.json({ error: { code, message: code } }, status);
  }

  private versioned(request: FakeRequest, version: string, body: unknown): Response {
    if (request.headers['If-None-Match'] === `"${version}"`) return new Response(null, { status: 304 });
    return this.json(body, 200, version);
  }

  private route(request: FakeRequest): Response {
    const { method, path } = request;
    if (method === 'POST' && path === '/v1/pairing/sessions') {
      return this.json(
        { sessionId: 'ps_1', code: 'ABCD2345', pollSecret: this.pollSecret, expiresAt: new Date(Date.now() + 300_000).toISOString(), pollIntervalMs: 2000 },
        201,
      );
    }
    if (method === 'GET' && path === '/v1/pairing/sessions/ps_1') {
      if (request.headers.Authorization !== `Bearer ${this.pollSecret}`) return this.error(401, 'UNAUTHORIZED');
      if (!this.pairingReady) return this.json({ status: 'PENDING', token: null, tokenExpiresAt: null });
      this.pairingReady = false;
      return this.json({ status: 'READY', token: this.deviceToken, tokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    }

    if (this.rejectToken || request.headers.Authorization !== `Bearer ${this.deviceToken}`) return this.error(401, 'UNAUTHORIZED');

    if (method === 'GET' && path === '/v1/inbox') {
      const item = inboxItem({ activeProposalId: this.hasActiveProposal ? this.proposalNow.id : null });
      return this.versioned(request, `${this.inboxVersion}.${item.activeProposalId ?? ''}`, { ...inbox([item], `${this.inboxVersion}.${item.activeProposalId ?? ''}`) });
    }
    if (method === 'GET' && path === '/v1/items/item_1') {
      const item = { ...this.itemDetail.item, activeProposalId: this.hasActiveProposal ? this.proposalNow.id : null };
      const body = { ...this.itemDetail, item, version: `${this.itemDetail.version}.${item.activeProposalId ?? ''}` };
      return this.versioned(request, body.version, body);
    }
    if (method === 'POST' && path === '/v1/turns') {
      this.turns.push(request.body ?? {});
      if (this.dueQuestion && request.body?.noDueDate !== true) {
        return this.json({
          status: 'NEEDS_CLARIFICATION',
          question: 'Due: needs clarification. That time has already passed. Confirm "no due date" to add the task without one.',
          field: 'DUE',
        });
      }
      if (request.body?.kind === 'AI_DRAFT') {
        if (this.aiDraftResult === 'failed') {
          return this.json({ status: 'DRAFT_FAILED', reason: 'INVALID_OUTPUT', message: 'The AI draft was not usable.', fallback: 'TEMPLATES' });
        }
        if (this.aiDraftResult === 'rate_limited') return this.error(429, 'RATE_LIMITED');
      }
      this.proposalNow = this.nextProposal;
      this.hasActiveProposal = true;
      return this.json({ status: 'PROPOSAL', proposal: this.nextProposal });
    }
    if (method === 'POST' && path === '/v1/audio-turns') {
      if (this.audioStatus === 'not_configured') return this.error(503, 'SERVICE_UNAVAILABLE');
      this.audioTurns.push(request.body as { itemId: unknown; mimeType: unknown; audioBase64: string });
      this.proposalNow = this.nextProposal;
      this.hasActiveProposal = true;
      return this.json({ transcript: 'reply received', result: { status: 'PROPOSAL', proposal: this.nextProposal } });
    }
    const proposalPath = /^\/v1\/proposals\/([^/]+)(\/confirm|\/cancel)?$/.exec(path);
    if (proposalPath !== null) {
      if (method === 'GET' && proposalPath[2] === undefined) return this.versioned(request, this.proposalNow.version, this.proposalNow);
      if (method === 'POST' && proposalPath[2] === '/confirm') {
        this.confirmed.push(request.body ?? {});
        this.proposalNow = { ...this.proposalNow, state: 'CONFIRMED', nonce: null, receiptId: this.proposalNow.id, version: '1.CONFIRMED' };
        return this.json({ proposalId: this.proposalNow.id, state: 'CONFIRMED', receiptId: this.proposalNow.id });
      }
      if (method === 'POST' && proposalPath[2] === '/cancel') {
        this.proposalNow = { ...this.proposalNow, state: 'CANCELLED', nonce: null, version: '1.CANCELLED' };
        this.hasActiveProposal = false;
        return this.json(this.proposalNow);
      }
    }
    if (method === 'GET' && /^\/v1\/receipts\//.test(path)) return this.versioned(request, this.nextReceipt.version, this.nextReceipt);
    return this.error(404, 'NOT_FOUND');
  }

  count(method: string, path: string): number {
    return this.requests.filter((r) => r.method === method && r.path === path).length;
  }
}
