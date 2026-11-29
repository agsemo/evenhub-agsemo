# agsemo

Answer a Telegram request from your G2 glasses and log its Notion task, with a single confirmation.

agsemo is an app for the Even Realities G2 glasses. A teammate asks for something in a Telegram group. The glasses show
the request with open tasks from Notion as context, filtered by the configured project when one is set. You pick a
reply, read the exact result on the lenses, and
confirm with a long press. Only then does a server create the Notion task and send the Telegram reply, and the glasses
show one separate result for each of the two writes.

The app is live at [agsemo.ever-guild.net](https://agsemo.ever-guild.net), deployed from [source commit ad0663c](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628) at 09:33 UTC on 29 November 2026

On this release, a new real Telegram request completed the template flow through Even Hub simulator `0.9.5`, creating a Notion task and sending Telegram reply `391` after both preview pages were reviewed and the operator confirmed with a long press

The current release requires the reviewed Telegram source message to exist when sending its reply, the successful rerun kept its source message in place and does not test deletion of that source

The [live rerun protocol](docs/P0-PROTOCOL.md#live-p0-04-rerun-on-ad0663c-29-november-2026) records the new provider results, receipt and Notion UI check, while the [local verification snapshot](docs/P0-PROTOCOL.md#local-verification-snapshot-29-november-2026) records 1000 root tests, 235 G2 tests, all 31 UI checks and six basic simulator checks passing

The deployed service uses templates, with AI, speech transcription and physical G2 operation still unverified

[Watch the 1:45 live demo](https://agsemo.ever-guild.net/demo/) · [Download MP4](https://agsemo.ever-guild.net/demo/agsemo-105s.mp4)

The recorded run shows a new request from Telegram Web, both G2 preview pages, one long-press confirmation, the created Notion task and the actual threaded Telegram reply, with [recording evidence](docs/P0-PROTOCOL.md#live-demo-recording-29-november-2026)

The video uses the Even Hub simulator, a saved reply template and disclosed AI-generated narration

## Problem and audience

People who run a small team in Telegram and keep tasks in Notion turn chat messages into commitments all day: someone asks
for something, the coordinator answers in the chat and then types the task into Notion. On glasses you can see a request,
but answering it and logging the task still means taking out the phone, switching between two apps and doing the same
thing twice.

The audience is one coordinator or independent developer who already works this way and wants to handle a request in a
few gestures. agsemo is deliberately narrow: one Telegram group (optionally one topic), one Notion data source, one
user per pairing.

## Track

Track 04: AI Assistants & Work is the planned entry for this Even Realities G2 hackathon

No organizer response about Telegram eligibility is recorded

## How it works

1. **Consent and pairing.** The user talks to the bot in a private Telegram chat, agrees to the processing of the
   messages, and pairs the glasses with an 8-character code (`/pair CODE`). The glasses receive a revocable device
   token that lasts 24 hours.
2. **Handoff.** In the one allowed group, `/handoff@bot <request>` (an explicit command addressed to the bot, nothing
   else is read) becomes one work item. The server loads open tasks from the Notion data source as context, filtered
   by the configured project when one is set.
3. **Card.** The glasses list the open items. A card shows the request, the due date, the source and, on a swipe, the
   open Notion tasks shown as context.
4. **Reply.** The user picks one of the fixed reply templates, or, when a planner is configured, an AI draft (typed
   request or push-to-talk voice). A model only writes a draft. The server validates it against a strict schema and
   resolves the recipient and the due date itself.
5. **Exact preview.** The glasses show the recipient, the full reply text with its attribution line, the task title and
   the absolute due date with its time zone, split over as many pages as needed. Nothing is hidden.
6. **Confirm.** A long press on the last page confirms. A click never does.
7. **Writes and receipts.** The server creates the Notion task, then sends the Telegram reply. Each write has its own
   receipt: `SUCCEEDED`, `PARTIAL` (one write done, one not), `FAILED` or `UNKNOWN` (the outcome of a call cannot be
   known, for example after a timeout).

### Safety

- **No write without a confirm on the glasses.** A proposal is an immutable snapshot with a revision, a canonical hash
  and a nonce. The confirm must name all three. It expires after 120 seconds. Any change makes a new revision and
  needs a new look.
- **The server decides.** The model never executes anything and never picks a recipient or a time zone. Draft, targets
  and due date are validated on the server, and a draft that breaks the rules never becomes a proposal. Message text is
  treated as untrusted data, not as instructions.
- **No blind retry.** If a call may have gone out and the answer is lost, the step ends `UNKNOWN` and is never sent
  again on its own. After a restart a step left in `SENDING` becomes `UNKNOWN`. A failed Telegram reply after a created
  Notion task is `PARTIAL`; the task is not created a second time.
- **Scope.** A device token reaches only the items of its own principal. A handoff from another group, from an author
  without consent, or a forwarded one stores nothing and calls no model.
- **Privacy and retention.** Message text is kept 24 hours, raw audio is deleted after it is processed and in any case
  within 60 minutes, and receipts without content are kept 7 days (the defaults, set in `.env.example`; audio never exceeds 60 minutes).
  `/forget` in the private chat and `DELETE /v1/profile` revoke the tokens and consent and remove the stored work data;
  they do not delete messages already sent to Telegram or pages already created in Notion. Logs carry no message text,
  audio, tokens or keys; a log scanner is included (`npm run scan:logs`). The database holds no field-level
  encryption, so use synthetic messages and a test Notion database, not real work data.

## Architecture

```
 Telegram group --webhook/polling--> server (Node 24, SQLite) --Notion API--> tasks (read, create)
                                       |  ^        |  \--Telegram Bot API--> reply (send)
                                       |  |        \--Claude Messages API / OpenRouter, Whisper (drafts, optional)
                                  HTTPS JSON
                                       v  |
                          G2 app (Vite + Even Hub SDK, runs in the Even app WebView) <--> glasses
```

- `contracts/`: API types and JSON schemas of the proposal and the planner draft.
- `src/agsemo/core`, `src/agsemo/packs/work`: proposal lifecycle, canonical hash, due date resolution, templates,
  planner.
- `src/adapters/`: Telegram, Notion, Anthropic, OpenRouter and Whisper adapters, each with a local fake server.
- `apps/server`: HTTP API, SQLite migrations, pairing, outbox worker, retention.
- `apps/g2`: the glasses client, a separate package ([apps/g2/README.md](apps/g2/README.md)).
- `deploy/`: Caddy, systemd and provisioning files and the runbooks.
- `tests/`, `scripts/`: end-to-end tests on fakes, setup and check scripts.

## Status

Each row is one capability and shows how far it has been checked. "Local fakes" means automated tests against the
in-process fake Telegram, Notion, Claude, OpenRouter and Whisper servers. "Simulator" means the Even Hub simulator
0.9.5. The per-check record is in [docs/P0-PROTOCOL.md](docs/P0-PROTOCOL.md).

| Capability | Implemented | Tested on local fakes | Simulator-tested | Device-tested (physical G2) |
|---|---|---|---|---|
| Consent, pairing, revocation, `/forget` | yes | yes | pairing and re-pairing screens; live consent and pairing in the simulator | no |
| Telegram handoff, group and consent checks, dedupe | yes | yes | live handoff shown in the simulator; dedupe covered by tests | no |
| Open Notion task context and task creation | yes | yes | open tasks card; live page confirmed by API readback | no |
| Reply templates, exact paginated preview | yes | yes | yes, including the paging of a long draft | no |
| Confirm on a long press, no write before it | yes | yes | authorized live confirmation through simulator control API | no |
| Receipts `SUCCEEDED`, `PARTIAL`, `FAILED`, `UNKNOWN`, no blind retry | yes | yes | live `SUCCEEDED`; `PARTIAL` and `UNKNOWN` on fakes; `FAILED` not run in the simulator | no |
| Absolute due date with zone, due date question | yes | yes | yes: the date in the preview, the question screen, the answer "no due date" and the `No due date will be set` page | no |
| AI draft (Claude, OpenRouter backup) | yes | yes, on fake provider servers | yes, on a fake Claude server: the "AI draft" row, the AI preview and one confirm | no |
| Voice push-to-talk and Whisper | yes | yes, on fake frames and a fake Whisper server | not run, the simulator opens the host microphone | no |
| Deployment files and runbooks | yes | scripts tested | HTTPS, health and CORS checks passed on the live host; host reboot persistence unverified | not applicable |
| `.ehpk` package | builds and is scanned for keys | yes | not applicable | no |

**Live results and remaining checks:**

| Check | Meaning | Status |
|---|---|---|
| P0-04 | one live Notion page and one live Telegram reply after confirmation through the G2 simulator | PASS ([run record](docs/P0-PROTOCOL.md#live-p0-04-run-29-november-2026)) |
| S4 | glasses microphone to Whisper, voice | NOT_RUN; voice is not claimed to work on physical glasses |
| S5 | HTTPS and CORS from the G2 simulator origin | PASS; a physical-glasses origin was not tested |
| S6 | live Telegram handoff shown in the G2 simulator | PASS |
| S7 | live Notion query and create, confirmed by API readback | PASS |
| S9 | physical glasses | NOT_RUN; no physical-glasses test was run |
| Provider gate | real Claude or OpenRouter and Whisper request, data terms | NOT_RUN; AI and STT were not configured |
| HOST-LIVE | deployed host, live CORS and live P0-04 run through simulator | PASS ([run record](docs/P0-PROTOCOL.md#live-p0-04-run-29-november-2026)) |
| Package ID check | `evenhub pack -c`, needs an Even Hub login | NOT_RUN |

**Remaining:** physical G2 testing, AI and STT provider checks, host-reboot persistence verification, a demo video and a short tester trial

## What existed before Nov 23

The official build period started on 23.11.2026 at 12:00 Dubai time (09:00 CET)

The initial application implementation was written on 20 and 21 November, before the start

Three fixes were written during the official period on 29 November: the [end-to-end fixture date correction](https://github.com/agsemo/evenhub-agsemo/commit/37e87238e4efed2861fad234e7588f3ecfbcdf3b), the [retention cleanup correction](https://github.com/agsemo/evenhub-agsemo/commit/9448bc0e4951ad522fd48148a6eed26b627bf708), and the [G2 simulator due-date fixture correction](https://github.com/agsemo/evenhub-agsemo/commit/8fc66347a564e7de6157c71c25eb48f4fd5c3a39)

The repository began with a license file and logo assets on 19 November

Product specification and design notes were written before the start; they are not published and no text from them is in this repository

Independent Even Hub SDK smoke experiments belong to another prototype and are not used as evidence here

[PRIOR_ART.md](PRIOR_ART.md) lists commit history through the accepted source cutoff

## Quick start from a clean machine

Prerequisites are Node 24 (`node --version` shows `v24.x`) and npm

The code runs TypeScript directly, and the Even Hub simulator comes from the `apps/g2` dev dependencies

An earlier documented run used macOS on Apple silicon, and a fresh setup and simulator review ran on Linux

Windows was not tested

```sh
git clone https://github.com/agsemo/evenhub-agsemo.git
cd evenhub-agsemo
npm ci
npm run typecheck
npm test                 # runs the current server and repository tests
```

### Try the loop in the terminal, no accounts

```sh
npm run demo:local
```

This starts the real server on a temporary SQLite file with a fake Telegram Bot API and a fake Notion API in the same
process, synthetic data only, and prints the API address (default `http://127.0.0.1:8787`). At the `demo>` prompt you
play the Telegram user, in this order:

```
start, agree, glasses, pair CODE, poll, handoff Send the launch checklist to the team, inbox, draft, confirm, status
```

`glasses` prints the pairing code that the glasses would show. After `confirm`, `status` shows the Notion page and the
Telegram reply as two separate results. `quit` stops it and removes the database. If port 8787 is taken, start it with
another one, for example `PORT=8788 npm run demo:local`.

### Try it on the glasses simulator

```sh
cd apps/g2
npm ci
npm test                 # runs the current G2 client tests
npm run build
npm run smoke            # about 5 seconds: startup page, a text change in a screenshot, one input, exit
npm run smoke:ui         # about 3 minutes: drives every screen against a local server and the fakes
```

`smoke` and `smoke:ui` start everything they need (a local server on a temporary database with the fakes, a dev server
and the simulator) and stop it again. They need a desktop session, because the simulator opens a small window, and free
local ports. Evidence goes to `apps/g2/.smoke/`. `npm ci` in `apps/g2` prints an audit warning about the Vite dev server
(`esbuild`, a development-only package; it is not part of the bundle). Do not run `npm audit fix --force`: it upgrades
Vite across a major version.

To use the simulator by hand instead, run the demo and the client side by side, each in its own terminal:

```sh
npm run demo:local                                                    # terminal 1, in the repository root
cd apps/g2 && AGSEMO_API_BASE=http://127.0.0.1:8787 npm run dev       # terminal 2
cd apps/g2 && npm run simulate                                        # terminal 3
```

Keep the demo's port in `AGSEMO_API_BASE`, and keep port 5173 free: the demo only allows the browser origin of the dev
server on `localhost:5173`. In
the demo prompt type `start`, then `agree`, read the code on the simulated glasses, type `pair CODE`, then `handoff
Send the launch checklist to the team`, and use the simulator's controls (click, double click, long press, scroll) to
open the item, pick a reply and confirm on the last preview page. Do not long-press on an item card: that starts the
voice path, which opens the microphone of your computer.

The G2 client is documented in [apps/g2/README.md](apps/g2/README.md), screenshots of every screen are in
[apps/g2/docs/screens](apps/g2/docs/screens) (made by the final build in a run where all checks passed).

## With real services

Everything above needs no account. The live setup needs a Telegram account, a Notion workspace you may write test data
into, optionally a Claude or OpenRouter key and an OpenAI key (Whisper), and a server with a domain. Use test accounts
and synthetic messages only. Copy `.env.example` to `.env` and fill in the values; secrets go only there.

| Step | Command | What it does |
|---|---|---|
| Telegram bot | create it with BotFather, then `npm run setup:telegram -- --whoami`, `--discover`, then without flags | checks the bot, finds the group, topic and user ids, registers the webhook |
| Notion data source | `npm run setup:notion` (add `-- --dry-run` first), then `npm run smoke:notion` | creates a synthetic test database with the required properties and checks the schema and a read. `npm run smoke:notion -- --write` creates one test page. |
| AI and speech | `npm run check:providers` | sends only synthetic data to the planner and speech providers, prints redacted summaries, see [deploy/providers.md](deploy/providers.md) |
| Host | [deploy/README.md](deploy/README.md) and [deploy/provision.sh](deploy/provision.sh) | VPS, Caddy with TLS, systemd, persistent volume |
| Live run | [deploy/live-run.md](deploy/live-run.md) | the ordered runbook from an empty server to the P0-04 evidence |
| Package | `cd apps/g2 && AGSEMO_API_BASE=https://<api-host> npm run pack` | builds the stamped manifest and `agsemo.ehpk`, scanning the bundle for keys |

The template flow needs no provider at all. With `PLANNER_PROVIDER` set, the reply list gets an AI draft entry.

## Tests and checks

| Command | Scope |
|---|---|
| `npm test` (root) | server, core, adapters, scripts, end-to-end on fakes, repository hygiene |
| `npm test` (`apps/g2`) | pure modules and the runtime on in-memory fakes |
| `npm run scan:history` | secret scan over the whole git history |
| `npm run scan:logs` | scans a server log for secrets, message text and audio |
| `npm run smoke`, `npm run smoke:ui` (`apps/g2`) | simulator checks |

The protocol with one entry per P0 check is [docs/P0-PROTOCOL.md](docs/P0-PROTOCOL.md). Checks that need voice, hardware
or live accounts are in [docs/MANUAL-CHECKLIST.md](docs/MANUAL-CHECKLIST.md).

## Limits

- One Telegram group and optionally one topic, one Notion data source, one paired user. The Notion data source needs
  the properties `Name`, `Status`, `Due`, `Source` and `RequestId` (and optionally `Project`); the server refuses to
  start on a mismatch.
- The glasses show text and lists only. Text is at most 999 bytes per container and a list row at most 63 bytes in the
  simulator 0.9.5; the client splits long text into pages. Only Latin and Cyrillic text was measured. Status marks are
  `● ○ ■ □ ▶ ◀ ━`.
- A confirmed proposal runs once. There is no edit or undo of a sent Telegram reply or a created Notion task.
- The AI model is only asked for a draft. The planner has a daily limit per person.

## License and notices

MIT, see [LICENSE](LICENSE). Third-party packages and trademarks are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The agsemo mark in `asset/` is part of this repository.
