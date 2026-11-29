# P0 protocol: recorded verification snapshots

The current local verification and the historical P0 entries below each name the source snapshot they tested

Allowed statuses are `PASS`, `FAIL`, `NOT_RUN` and `BLOCKED`

A check that needs a secret, a live account, a host or the simulator is not marked `PASS` because ordinary offline CI is green

## Local verification snapshot: 29 November 2026

The following local checks ran on [`8fc6634`](https://github.com/agsemo/evenhub-agsemo/commit/8fc66347a564e7de6157c71c25eb48f4fd5c3a39) on 29 November 2026, before the live deployment recorded below

This summary records local evidence for the current source snapshot and does not transfer the historical per-check results below

| Check | Command or method | Result |
|---|---|---|
| Root tests | `npm test` | 1,000 passed, 0 failed, 0 skipped |
| Root typecheck | `npm run typecheck` | PASS |
| G2 tests | `cd apps/g2 && npm test` | 235 passed, 0 failed, 0 skipped |
| G2 typecheck and build | `npm run typecheck` and `npm run build` in `apps/g2` | PASS |
| Basic simulator smoke | `npm run smoke` in `apps/g2` | 6 of 6 checks PASS |
| UI simulator smoke | `npm run smoke:ui` in `apps/g2` | 31 of 31 checks PASS |
| Package and bundle | `npm run pack`, `npm run verify:package`, `npm run scan:bundle` in `apps/g2` | PASS, package rebuild identical and bundle scan clean |
| History scan | `npm run scan:history` | PASS, 14 commits and 481 distinct file versions |
| Visual review | Simulator control API on a mapped Xvfb display | Ten frames reviewed: empty inbox, English and Cyrillic detail cards, a Cyrillic preview over four pages and an English preview over three pages; no clipped glyphs, detail and task-title ellipses were intentional |
| Live P0-04 | Real Telegram and Notion writes after G2 confirmation | NOT_RUN |

Simulator input came through the control API on a mapped Xvfb virtual display

The visual review does not establish operation on physical glasses or live provider access

## Live P0-04 run: 29 November 2026

| Field | Value |
|---|---|
| Deployed source | [`4ac9e23`](https://github.com/agsemo/evenhub-agsemo/commit/4ac9e23c0e52d8c1dbe85b9e74c7969c263ffe7a) |
| Public origin | [https://agsemo.ever-guild.net](https://agsemo.ever-guild.net) |
| Run ID | `live-20261129-guild` |
| Date | 29 November 2026 |
| Test client | Even Hub simulator `0.9.5`, simulator control API; no physical G2 was used |
| Status | PASS |

### Scenario and result

A user completed consent and pairing through Telegram and sent a live handoff that appeared in the G2 simulator

At the user's request, the operator reviewed both preview pages and confirmed through the simulator control API with a long press

The deployed service used a fixed reply template with `PLANNER_PROVIDER=none` and no STT configuration

The live P0-04 run ended `SUCCEEDED`: one Notion page was created and one Telegram reply was sent, with one attempt for each write and the first external write beginning 436 ms after confirmation

The Notion API readback returned HTTP 200, and the page title, data source and no-due value matched the preview

The Telegram Bot API acknowledged message `387`; the Telegram native UI was not independently checked

The two receipts matched the provider results, and the [live receipt screenshot](../apps/g2/docs/screens/live-2026-11-29-receipt.png) shows Done and both provider references

The generated server report returned PASS

The 396-line log scan found no matches across 17 secret-shaped patterns, three configured secrets and two demo phrases

An API-only restart passed with the counts unchanged before and after: one principal, one session, one binding, one work item, two proposals (one expired and one succeeded), two outbox rows and two receipts

### Host and data limits

HTTPS checks passed with the root page and `/healthz` returning HTTP 200, while CORS accepted the configured simulator origin and rejected a foreign origin

The live host used its persistent root disk, with about 1 GB free; no separate volume was attached and host-reboot persistence was not tested

A daily backup with three-day retention is enabled, and the backup after the confirmed write passed its integrity check and scratch restore, recovering 16 tables with zero foreign-key errors

Backups are on the same disk and do not protect against disk loss

AI and STT providers were not configured or tested live

The simulator result does not establish operation on physical G2 glasses

## Live P0-04 rerun on ad0663c: 29 November 2026

Run `live-ad0663c-20261129` used deployed source [ad0663c](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628) at the same live origin, with Even Hub simulator `0.9.5`, the fixed reply template and real Telegram and Notion services

The user sent a new handoff, source message `390`, then paired a fresh simulator session after the old session stopped updating its display

The operator reviewed both preview pages and confirmed through the simulator control API at `10:01:12.922 UTC`, the reply targeted the test group and the Notion task had no due date

Before confirmation, this proposal had no outbox steps or receipts and the Notion query found no page with the new title

| Check | Result |
|---|---|
| Proposal | `prop_-hyMWUGFp8X6kK2QamxXzw`, revision 1, `SUCCEEDED` |
| Notion | Page `427bcd0d-0b8d-816a-b19a-e7a58e226dc4`, one attempt, API readback HTTP 200 |
| Notion content | Title, data source, no-due value and source link to message `390` matched the preview, the page was also opened in the Notion interface |
| Telegram | Bot API acknowledged reply `391`, one attempt, native Telegram UI not independently checked |
| Ordering | First write started 120 ms after confirmation, no outbox step or receipt existed before confirmation |
| G2 receipt | [Done, Notion created and Telegram sent](../apps/g2/docs/screens/live-ad0663c-receipt.png) |
| Log scan | 110 lines checked against 17 secret-shaped patterns, no matches |
| Backup | A fresh SQLite backup after the run passed its integrity check |

The two existing writes from the earlier run remained separate from this proposal

The successful path kept its source message, deletion of the source between preview and confirmation has not been tested against real Telegram

Before the rerun, the old simulator session logged inbox revision 22 while still displaying receipt revision 20, later gestures were rejected as stale and no new writes occurred from that view

A fresh simulator session and normal pairing restored the UI, the cause and recovery path are tracked in [issue 47](https://github.com/agsemo/evenhub-agsemo/issues/47)

This is one additional operator-driven simulator run, not a physical G2 check, a three-person pilot or a completed demo video

## Live demo recording: 29 November 2026

[Watch the 105-second recording](https://agsemo.ever-guild.net/demo/) from [deployed commit ad0663c](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628), using Even Hub simulator `0.9.5` and real Telegram and Notion services

The synthetic request was `Please send the launch checklist`, submitted from the real Telegram Web client as source message `393`

The operator reviewed the exact reply, recipient, bot attribution, task title and absence of a deadline, then confirmed through the simulator long-press control at `16:31:50.656 UTC`

Before confirmation, the proposal was `AWAITING_CONFIRMATION` with no outbox steps, the earlier Notion query returned no task with this title

- Proposal: `prop_zn8BEvqElQJOMaScDJ2SIQ`, both steps succeeded on their first attempt
- Notion started at `16:31:51.095 UTC`, returned page `427bcd0d-0b8d-812a-bea2-f896f17b4b98` and finished at `16:31:51.492 UTC`
- Telegram started at `16:31:51.494 UTC` and returned reply `394` at `16:31:51.901 UTC`
- Native Telegram Web showed reply `394` quoting source `393`, the recorded Notion interface showed the new title, no due date and the source link
- API readback returned exactly one matching Notion page, its request ID and content matched this proposal
- [G2 receipt](../apps/g2/docs/screens/live-demo-20261129-receipt.png) showed both provider results

Ordering is established by server proposal and outbox timestamps, the minute-level `created_time` returned by Notion is not used to order events within that minute

The temporary per-owner quota increase was restored to 4 after the run, existing counters were retained and the global limit stayed at 12

The video keeps confirmation-to-receipt footage continuous at real speed, shortens reading pauses before confirmation and identifies the AI-generated narration on the final card

The connection segment records teammate consent and explains owner pairing against an already paired owner session, it does not show a fresh owner pairing

This verifies the recorded template path and both native service interfaces, physical G2, microphone, live model drafting, source-message deletion and a three-person pilot remain outside this run

## Historical snapshot: 21 November 2026

The detailed P0 entries below preserve the checks on [commit 25853a6](https://github.com/agsemo/evenhub-agsemo/commit/25853a667b8779494afd48f5a9c70cb79ca476b8) and do not establish results for later source changes

### Build and environment

| Field | Value |
|---|---|
| Commit | `25853a6`, the working tree that was tested (no change to code or scripts after the runs below) |
| Date of the runs | 21.11.2026 (UTC+02:00), 01:10 to 01:40 |
| CI run on this commit | `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196` |
| OS and machine | macOS 26.1 (25B78), arm64 |
| Runtime | Node 24.15.0, npm 11.12.1 |
| Root package | TypeScript 7.0.2, ajv 8.20.0, `@anthropic-ai/sdk` 1.12.0, built-in `node:sqlite` |
| G2 package | `@evenrealities/even_hub_sdk` 0.0.16, `@evenrealities/evenhub-cli` 0.2.0, `@evenrealities/evenhub-simulator` 0.9.5, Vite 5.4.21, TypeScript 5.9.3 |
| Providers | none: local fake Telegram, Notion, Anthropic, OpenRouter and Whisper servers, a temporary SQLite file |

The fakes stand in for the services. They never replace the live result of P0-04.

### Runs behind the entries

| Run | Command | Result |
|---|---|---|
| R1 | `npm test` in the repository root | 982 tests, 981 passed, 0 failed, 1 skipped (the `provision.sh passes shellcheck when it is installed` test, because shellcheck is not installed on this machine; the CI runner has it) |
| R2 | `npm run typecheck` in the root; `npm run typecheck` and `npm run build` in `apps/g2` | clean; the build succeeds |
| R3 | `npm test` in `apps/g2` | 233 tests, 233 passed |
| R4 | `npm run smoke` in `apps/g2` | 6 of 6 checks PASS (S1, S2 twice, S3, exit by double click, simulator log) |
| R5 | `npm run smoke:ui -- --docs`, then `npm run smoke:ui`, in `apps/g2` | **31 of 31 checks PASS in both runs**, in six simulator sessions of 10, 34, 21, 42, 18 and 21 seconds (the first run copied the screenshots to `apps/g2/docs/screens`). The checks are listed under P0-11. |
| R6 | `npm run scan:history` in the root | 8 commits on all refs, 434 distinct file versions: clean. The commit that records this tree is not in that count. |
| R7 | `npm run build` and `npm run scan:bundle` in `apps/g2`; `npm run pack` | bundle and manifest clean (3 files); the packaged `.ehpk` (51325 bytes) clean (4 files) |

Raw output of R1 to R5 was kept outside the repository. The simulator was never asked to open the microphone
(`audioControl(true)` is not called anywhere in these runs) and no process was left running.

## Summary

| ID | Check | Status |
|---|---|---|
| P0-01 | Pair scope | PASS |
| P0-02 | Consent and foreign group | PASS |
| P0-03 | Telegram update dedupe | PASS |
| P0-04 | Main read and write (live) | NOT_RUN |
| P0-05 | No confirm, no write | PASS |
| P0-06 | Double confirm | PASS |
| P0-07 | Edited proposal | PASS |
| P0-08 | TTL | PASS |
| P0-09 | PARTIAL | PASS |
| P0-10 | UNKNOWN | PASS |
| P0-11 | Rendering and input (simulator) | PASS |
| P0-12 | Secret scan | PASS |

## P0-01 Pair scope

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite |
| Date | 21.11.2026 |
| Scenario | Two principals exist. A device token of one tries to read items, proposals and receipts of the other, directly and over HTTP. |
| Expected | A session reaches only items of its own principal. A foreign id answers 404 and exposes nothing. |
| Observed | As expected in all three tests. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `apps/server/src/services/sessions.test.ts`: "P0-01 #9 AC3 a device token reaches only its own principal, and nothing of another principal is reachable through it". `apps/server/src/services/proposals.test.ts`: "P0-01 principals see only their own items, proposals and receipts". `apps/server/src/routes/work-flow.test.ts`: "P0-01 over HTTP another principal gets 404 for items, proposals and receipts". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-02 Consent and foreign group

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite, fake Telegram and fake providers |
| Date | 21.11.2026 |
| Scenario | A handoff arrives from a group that is not allowed, from an author who never consented, from a user whose consent was revoked, and as a forwarded message. Pairing and audio turns are tried without consent. |
| Expected | No text is stored, no work item is created, no principal or token is issued, and no planner or transcription call is made. |
| Observed | As expected. 11 tests carry the ID and passed. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `apps/server/src/services/telegram-ingest.test.ts` ("P0-02 a handoff from a group that is not allowed stores no text and creates nothing", "P0-02 a handoff from an author without consent stores no text and creates nothing", "P0-02 consent revoked after pairing stops handoffs", "P0-02 a forwarded handoff is not the forwarder handoff: nothing is stored and nothing is created"), `apps/server/src/routes/webhooks.test.ts` ("P0-02 a handoff from a group that is not allowed or an author without consent stores no text and calls no AI", "P0-02 an author who never consented is not stored even in the allowed group"), `apps/server/src/services/consent.test.ts`, `apps/server/src/services/directory.test.ts`, `apps/server/src/services/pairing.test.ts`, `apps/server/src/services/ai-draft.test.ts` ("P0-02 #25 without consent an AI draft reaches no provider"), `apps/server/src/services/audio-turns.test.ts` ("P0-02 without consent there is no transcription and no planner call"). Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-03 Telegram update dedupe

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite |
| Date | 21.11.2026 |
| Scenario | The same Telegram `update_id` is delivered twice, in the service and over the HTTP webhook. |
| Expected | One work item. |
| Observed | One work item in both tests. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `apps/server/src/services/telegram-ingest.test.ts`: "P0-03 a repeated update_id yields one WorkItem". `apps/server/src/routes/webhooks.test.ts`: "P0-03 a repeated update_id yields one WorkItem over HTTP". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-04 Main read and write (live)

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | none: this check needs a real test Telegram bot and group, a real Notion test workspace, a deployed host and the glasses or simulator |
| Date | not run |
| Scenario | After a confirm on the glasses, one real Notion test page is created and one real Telegram reply is sent. A separate run ID, the provider IDs and the result are kept. |
| Expected | A real test page exists in Notion, a real reply exists in the test group, no write started before the confirm, and the receipt shows two separate results. |
| Observed | Not run. No live service has been called. |
| Status | **NOT_RUN** |
| Evidence | None for the live check. Only a rehearsal on fakes exists, and its test name says so: `tests/e2e/p0-04-local.test.ts`, "P0-04 (local rehearsal, not the live check) consent, pairing, handoff, preview, confirm and two writes". It does not count as P0-04, and neither does the CI run `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`, which has no live service. The live procedure is part 6 of [deploy/live-run.md](../deploy/live-run.md); `npm run report:p0-04` prints the protocol entry from the server database. |

## P0-05 No confirm, no write

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, Even Hub simulator 0.9.5, local SQLite and fakes |
| Date | 21.11.2026 |
| Scenario | A proposal is drafted, shown and left alone. Drafting is also done from the glasses in the simulator. A confirm is then sent. |
| Expected | Zero external writes before an authorized confirm; a confirm only queues, and the confirmed payloads are exactly what was previewed. |
| Observed | As expected. In the simulator run on this commit, after drafting there were 0 confirm requests, 0 Notion pages and 0 Telegram replies, and a long press on a non-final preview page and clicks did not confirm. |
| Status | **PASS** |
| Scope | local fakes and simulator |
| Evidence | `apps/server/src/services/proposals.test.ts`: "P0-05 nothing reaches an adapter before a confirm, and a confirm only queues". `apps/server/src/routes/work-flow.test.ts`: "P0-05 the worker sends nothing before a confirm and the confirmed payloads are exactly what was previewed". Simulator checks in `apps/g2/scripts/smoke-ui.ts` that passed in run R5: "P0-05 drafting writes nothing", "P0-11 long press on a non-final preview page does not confirm", "P0-11 a click never confirms". Runs R1, R5, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-06 Double confirm

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite and fakes |
| Date | 21.11.2026 |
| Scenario | Two confirms of the same proposal arrive almost at once. |
| Expected | Each step is queued and executed once. Both callers get the same receipt. |
| Observed | One Notion create and one Telegram reply; the same response for both calls. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `apps/server/src/services/proposals.test.ts`: "P0-06 two near-simultaneous confirms enqueue each step once and return the same response". `tests/e2e/p0-04-local.test.ts`: "P0-06 a double confirm executes once and both calls see the same receipt". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-07 Edited proposal

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite and fakes |
| Date | 21.11.2026 |
| Scenario | After a preview, the text, the target, the due date or the source message changes, and the old revision, hash and nonce are confirmed. |
| Expected | The old values are rejected as stale (HTTP 409), the change is a new revision, and a new look is needed. |
| Observed | As expected; nothing is queued by a stale confirm. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `src/agsemo/core/proposal.test.ts`: "P0-07 an old revision, hash or nonce is rejected as stale". `apps/server/src/services/proposals.test.ts`: "P0-07 a changed payload gets a new revision and the old revision, hash and nonce are rejected", "P0-07 a different target is a new revision", "P0-07 an edited source invalidates the open proposal and the next draft is built from the new text and revision", "P0-07 a changed due date is a new revision of the same proposal". `apps/server/src/routes/work-flow.test.ts`: "P0-07 and P0-08 over HTTP: a stale revision is 409, an expired proposal is 410, nothing is queued". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-08 TTL

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite, controlled test clock |
| Date | 21.11.2026 |
| Scenario | A confirm arrives 121 seconds after the proposal was created. |
| Expected | `PROPOSAL_EXPIRED` (HTTP 410), nothing is queued. |
| Observed | As expected. A confirm just inside the lifetime still works. |
| Status | **PASS** |
| Scope | local fakes. The expiry screen on the glasses is checked in the simulator run (see P0-11). |
| Evidence | `src/agsemo/core/proposal.test.ts`: "P0-08 a confirm at or after the expiry is rejected and the proposal moves to EXPIRED". `apps/server/src/services/proposals.test.ts`: "P0-08 a confirm after 121 seconds is rejected with PROPOSAL_EXPIRED and enqueues nothing". `apps/server/src/routes/work-flow.test.ts`: "P0-07 and P0-08 over HTTP: ...". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-09 PARTIAL

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite and fakes with a controlled failure |
| Date | 21.11.2026 |
| Scenario | The Notion create succeeds and the Telegram reply is rejected. |
| Expected | A `PARTIAL` receipt with a separate status per write. No new Notion create. |
| Observed | `PARTIAL`, one Notion page, Telegram `FAILED`. After the partial result the item stays open for a reply-only follow-up and no second task is created. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `apps/server/src/worker/outbox.test.ts`: "P0-09 Notion success then Telegram rejection is PARTIAL and Notion is never created again". `tests/e2e/p0-04-local.test.ts`: "P0-09 Notion succeeds and Telegram rejects: PARTIAL, one Notion create, separate receipts". `tests/e2e/hardening.test.ts`: "P0-09 after a partial result the item stays open for a reply-only follow-up, and no second task is created". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-10 UNKNOWN

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, TypeScript 7.0.2, local SQLite and fakes that time out or hang |
| Date | 21.11.2026 |
| Scenario | A call times out after it may have been sent (Notion or Telegram), an adapter throws or hangs, or the server restarts with a step left in `SENDING`. |
| Expected | The step ends `UNKNOWN`, nothing later is started, and nothing is sent again. |
| Observed | As expected in all cases, including the restart recovery. |
| Status | **PASS** |
| Scope | local fakes |
| Evidence | `apps/server/src/worker/outbox.test.ts`: "P0-10 a Notion timeout after a possible send is UNKNOWN, Telegram never starts, nothing is retried", "P0-10 a Telegram timeout after Notion success is UNKNOWN and Telegram is not retried", "P0-10 a thrown adapter error and a hung adapter both end as UNKNOWN". `apps/server/src/app.test.ts`: "P0-10 starting the background work turns a step left in SENDING into UNKNOWN, skips Telegram and sends nothing". `tests/e2e/p0-04-local.test.ts`: "P0-10 a Telegram call that never answers ends UNKNOWN and is not retried". Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## P0-11 Rendering and input (simulator)

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, `@evenrealities/evenhub-simulator` 0.9.5, `@evenrealities/even_hub_sdk` 0.0.16, Vite 5.4.21, TypeScript 5.9.3, local server with fake Telegram, Notion and Claude (Messages API) servers |
| Date | 21.11.2026 |
| Scenario | Drive the glasses through the simulator automation API: a click without `eventType`, scroll and paging, a double click on a root screen and on a deeper screen, long press on a non-final and on the final preview page. The preview must show target, exact reply, task title and due line without cutting anything. The due date question and the AI draft are driven the same way. |
| Expected | Click without `eventType` opens the selected item, a double click goes back (and exits at the root), a click never confirms, a long press confirms only on the last page and only once, and the required preview fields are readable on pages. |
| Observed | **Unit level:** all 233 tests of `apps/g2` pass, including 13 tests that carry the ID. **Simulator, `npm run smoke`:** S1, S2, S3 (a click without `eventType` reaches the handler) and the double click that asks the host to exit (`shutDownPageContainer(1)`) all pass (6 of 6). **Simulator, `npm run smoke:ui`:** 31 of 31 checks pass, in two complete runs on this tree. They are, in order: pairing screen; root screen with an empty inbox; a new session pairs again and shows the server state; a click without `eventType` opens the selected item; a double click on a deeper screen goes back; the reply list without AI drafting offers the four templates only; drafting writes nothing (0 confirm requests, 0 Notion pages, 0 Telegram replies); a long press on a non-final preview page does not confirm; the last preview page shows the task title and an absolute due date with its zone; a click never confirms; a long press on the last page confirms once (1 confirm, 1 Notion page, 1 Telegram reply); the receipt `SUCCEEDED` shows `Notion: created` and `Telegram: sent`; **due question:** an unclear due date shows the question and writes nothing, a long press neither answers nor writes, a double click goes back and sends nothing, a click answers "no due date" (the same request is sent again with `noDueDate` true, 3 turn requests in all) and opens a preview, and the last page of that preview says `No due date will be set` with nothing written; a long draft is split into 3 pages and the last one carries the confirm gesture; rejecting a draft sends a cancel and writes nothing; the receipt `PARTIAL` shows `Notion: created` and `Telegram: failed`; the receipt `UNKNOWN` shows `Telegram result unknown. Do not retry yet.` and the reply was attempted once; a new session never confirms a waiting draft; a draft left alone expires on screen (server clock moved 121 s) and nothing is written; the root double click shows the system exit dialog; **AI draft:** the reply list offers "AI draft" first, the fake Claude server received exactly one request, the preview opens with "Written by AI. Read every line before you confirm." and the claims, the reply page shows the drafted text with its attribution, the task page shows the drafted title, one long press writes exactly one Notion page and one Telegram reply, and the receipt is `SUCCEEDED`. |
| Notes | The due date question and the AI draft are on a fake backend: the server is the real application, the planner is the real one talking to a local fake of the Claude Messages API, and the answer of the fake is one scripted valid draft. The simulator keeps no stored values between sessions, so each new session pairs again; restoring a stored token is covered by unit tests only. A 3 s Telegram timeout and a server clock moved forward by 121 s shorten the `UNKNOWN` and expiry checks; the outcome mapping is the same as in production. In sessions 1 to 5 the proxy hides the `aiDraft` flag in the item answer so the template checks run unchanged (a display fixture); in session 6 it does not. That a server without a planner omits the flag is covered by the server test "without a planner the item says so and an AI draft points to the templates" in `tests/e2e/ai-draft.test.ts`. The microphone is never opened. |
| Status | **PASS** |
| Scope | simulator, local server and fakes. No physical glasses and no live provider. |
| Evidence | `apps/g2/src/input.test.ts`: "P0-11 a click without eventType in a sysEvent is a click on the current view". `apps/g2/src/machine.test.ts`: "P0-11 root double click asks the system exit dialog, deeper screens go back", "P0-11 a click without eventType on the first row opens that item", "P0-11 a click never confirms and a long press confirms only on the last page", "P0-11 an event from a previous screen cannot confirm a new card". `apps/g2/src/view.test.ts`: "P0-11 the preview carries the target, the exact reply with attribution, the task title and the due line", "P0-11 nothing required is hidden: long text is split into pages by byte size and every page fits", "P0-11 the recording indicator reads REC 0:04 on the card while held". `apps/g2/src/runtime.test.ts`: "P0-11 the whole loop by gestures: ...", "P0-11 a long press on the first preview page does not confirm", "P0-11 a long press that follows a click within 400 ms is the tail of that click and confirms nothing", "P0-11 PARTIAL and UNKNOWN receipts show a status for each write", "P0-11 root double click shows the system exit dialog and deeper screens go back". Simulator: `apps/g2/scripts/smoke.ts` and `apps/g2/scripts/smoke-ui.ts`; the screens of the final build, copied by the passing run, are in [apps/g2/docs/screens](../apps/g2/docs/screens) (the due date question is `ui-25-due-question.png`, the AI draft is `ui-26` to `ui-29`). Runs R3, R4, R5, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196` (CI does not run the simulator). |

## P0-12 Secret scan

| Field | Value |
|---|---|
| Commit | `25853a6` |
| Environment | macOS 26.1 arm64, Node 24.15.0, git history of this repository |
| Date | 21.11.2026 |
| Scenario | Scan the published tree, the whole git history, the G2 bundle and manifest and the packaged `.ehpk` for key shapes, environment files, agent files, file names of non-public documents and attribution lines. Check that logs of the audio path never carry audio or transcripts. |
| Expected | No live key, no real conversation, no forbidden file anywhere. |
| Observed | The hygiene test over the tree passes. `scan:history`: 8 commits, 434 file versions, clean (run before the commit that records this tree). `scan:bundle`: 3 files clean after `npm run build`, and 4 files clean after `npm run pack` (which includes `agsemo.ehpk`, which is not committed). Fixtures contain only synthetic messages (`tests/fixtures-synthetic.test.ts`). |
| Status | **PASS** |
| Scope | local fakes, history scan, bundle scan, packaged `.ehpk` |
| Evidence | `tests/hygiene.test.ts`: "P0-12 the published tree has no agent files, copies of non-public documents, key-shaped strings or attribution lines". `scripts/scan-history.test.ts` and the command `npm run scan:history` (R6). `apps/g2/scripts/scan-bundle.test.ts` ("P0-12 a clean build directory and manifest pass", "P0-12 the real build output and stamped manifest are clean", and four more) and `npm run scan:bundle`, `npm run pack` (R7). `apps/server/src/services/audio-turns.test.ts`: "P0-12 the audio turn never logs the audio or the transcript, on success or on any error path". `scripts/scan-logs.ts` is the tool for the server log of a live run (a live log was not available). Run R1, `https://github.com/agsemo/evenhub-agsemo/actions/runs/44839045196`. |

## How to re-run each check

Run everything once, from a clean checkout:

```sh
npm ci && npm run typecheck && npm test                    # R1, R2: P0-01 to P0-03, P0-05 to P0-10, P0-12
cd apps/g2 && npm ci && npm run typecheck && npm test     # R2, R3: P0-11 (unit level), bundle scan tests
cd apps/g2 && npm run smoke                                # R4: simulator S1 to S3
cd apps/g2 && npm run smoke:ui                             # R5: simulator, the rest of P0-11 (about 3 minutes, 31 checks)
```

To run only the tests of one check, pass the files of the table below to `node --test`, optionally with
`--test-name-pattern "P0-07"` placed before the files. Run it on those files, not on the whole glob, because a name filter over every test file
leaves one fake server open and the run does not end.

| Check | Command |
|---|---|
| P0-01 | `node --test --test-name-pattern "P0-01" apps/server/src/services/sessions.test.ts apps/server/src/services/proposals.test.ts apps/server/src/routes/work-flow.test.ts` |
| P0-02 | `node --test --test-name-pattern "P0-02" apps/server/src/services/telegram-ingest.test.ts apps/server/src/routes/webhooks.test.ts apps/server/src/services/consent.test.ts apps/server/src/services/directory.test.ts apps/server/src/services/pairing.test.ts apps/server/src/services/ai-draft.test.ts apps/server/src/services/audio-turns.test.ts` |
| P0-03 | `node --test --test-name-pattern "P0-03" apps/server/src/services/telegram-ingest.test.ts apps/server/src/routes/webhooks.test.ts` |
| P0-04 | live only, follow part 6 of [deploy/live-run.md](../deploy/live-run.md), then `npm run report:p0-04 -- --run-id <id>`. The rehearsal on fakes is `node --test tests/e2e/p0-04-local.test.ts` and does not count. |
| P0-05 to P0-08 | `node --test --test-name-pattern "P0-0[5-8]" src/agsemo/core/proposal.test.ts apps/server/src/services/proposals.test.ts apps/server/src/routes/work-flow.test.ts` |
| P0-09, P0-10 | `node --test --test-name-pattern "P0-09" --test-name-pattern "P0-10" apps/server/src/worker/outbox.test.ts apps/server/src/app.test.ts tests/e2e/p0-04-local.test.ts tests/e2e/hardening.test.ts` |
| P0-11 | `cd apps/g2 && node --test --test-name-pattern "P0-11" src/input.test.ts src/machine.test.ts src/view.test.ts src/runtime.test.ts`, then `npm run smoke` and `npm run smoke:ui` in `apps/g2` |
| P0-12 | `node --test tests/hygiene.test.ts`, `npm run scan:history`, then in `apps/g2`: `npm run build && npm run scan:bundle` (or `npm run pack` to include the `.ehpk`) |

Checks that no automated test can settle (voice on the glasses, relative time on a device, revocation by hand, prompt
injection by hand, Notion schema mismatch against a real workspace, rate limits) are in
[MANUAL-CHECKLIST.md](MANUAL-CHECKLIST.md).

## Current P0 verification – final candidate

This appendix records checks against [source commit 5c1128e](https://github.com/agsemo/evenhub-agsemo/commit/5c1128ef5227e815238df6f55eaec3084557adc6) on 29 November 2026

| Check | Result | Scope |
|---|---|---|
| Root tests | 1,001 of 1,001 passed, 0 failed, 0 skipped | Local tests and fakes |
| Root typecheck | PASS | Hook on the final candidate |
| G2 tests | 237 of 237 passed, 0 skipped | Local tests and fakes |
| G2 typecheck and build | PASS | Final candidate |
| Basic simulator smoke | 6 of 6 PASS | Simulator |
| UI simulator smoke | 31 of 31 PASS | Simulator control API |
| Pending-render recovery rehearsal | 17 of 17 PASS | Synthetic pending rebuild on the same WebView |
| Public hygiene, bundle scan and package manifest/content checks | PASS | Final candidate |
| History scan | PASS, 24 commits and 515 distinct file versions | All refs at final candidate |
| Production package artifact | Manifest, content and bundle verified; SHA-256 `5dc9de924ccdcc652eda1417def1b5796689659b2e57eb43e5c05de420635424` | Built with `AGSEMO_API_BASE=https://agsemo.ever-guild.net` |

The test totals do not establish hardware behavior or live provider behavior

| ID | Current result | Evidence scope |
|---|---|---|
| P0-01 | PASS | Root tests, local fakes |
| P0-02 | PASS | Root tests, local fakes |
| P0-03 | PASS | Root tests, local fakes |
| P0-04 | PASS on deployed [`ad0663c`](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628) only | Live Telegram and Notion run recorded in [the 29 November rerun](#live-p0-04-rerun-on-ad0663c-29-november-2026); no fresh live run on [`5c1128e`](https://github.com/agsemo/evenhub-agsemo/commit/5c1128ef5227e815238df6f55eaec3084557adc6) |
| P0-05 | PASS | Root tests and simulator, no external writes before confirmation |
| P0-06 | PASS | Root tests, local fakes |
| P0-07 | PASS | Root tests, local fakes |
| P0-08 | PASS | Root tests and simulator controlled clock |
| P0-09 | PASS | Root tests, simulated provider failure and `PARTIAL` state |
| P0-10 | PASS for tested timeout/restart cases | Root tests, local fakes; no host reboot claim |
| P0-11 | PASS for simulator checks | UI smoke and synthetic recovery rehearsal; no physical G2 or microphone check |
| P0-12 | PASS | Hygiene, bundle, package and final history checks; live-log evidence is dated separately |

The production package was built and verified but was not deployed for a new live write during this verification

The separate same-WebView rehearsal exercised a synthetic pending render rebuild and retained the session; it does not reproduce the original idle failure or establish its cause, tracked in [issue 47](https://github.com/agsemo/evenhub-agsemo/issues/47)

The live P0-04 result remains tied to deployed [commit ad0663c](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628), with evidence in the recorded rerun above; this appendix does not claim fresh live verification against the final candidate

No three-person pilot was run because three distinct participants were unavailable, so [issue 32](https://github.com/agsemo/evenhub-agsemo/issues/32) remains open
