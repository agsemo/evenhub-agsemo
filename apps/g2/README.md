# agsemo G2 client

Even Hub app for the Even Realities G2 glasses. It is a standalone package, not part of the root workspace. The overview,
the status table and the setup from a clean machine are in the [repository README](../../README.md); the recorded check
results are in [docs/P0-PROTOCOL.md](../../docs/P0-PROTOCOL.md).

```
npm ci
npm run dev        # Vite dev server on :5173
npm run simulate   # simulator against the dev server
npm run smoke      # headless simulator smoke of the scaffold (S1 to S3), evidence in .smoke/
npm run smoke:ui   # every screen and the P0-11 checks against a local server, evidence in .smoke/ui-*
npm run smoke:ui -- --docs   # the same, and copy the curated screenshots to docs/screens/ when all checks pass
npm test           # node --test on the pure modules and the runtime on in-memory fakes
npm run typecheck  # tsc for the app and for the smoke script
npm run build      # type check and production bundle in dist/
npm run pack       # build, stamp the manifest, write agsemo.ehpk
```

## What the app does

The glasses show one screen at a time and all state that matters lives on the server.

| Screen | Content | Input |
|---|---|---|
| Pairing | The 8-character code and `/pair CODE`, for 5 minutes | click: new code after expiry, double click: exit |
| Root | Paired state, open items and drafts in progress | click: inbox, double click: system exit dialog |
| Inbox | SDK list, `○` open item, `●` item with a draft | click: open, double click: back |
| Detail card | Two lines of the request, due date, source; swipe for related Notion tasks and evidence | click: reply, hold: speak, double click: back |
| Reply list | The fixed templates of the item (and the targets when there is more than one) | click: draft, double click: back |
| Preview | Target, exact reply text with its attribution, task title, due line, split into pages | swipe or click: pages, hold on the last page: confirm, double click: reject |
| Receipt | One status per write | click: inbox |

Only the symbols `● ○ ■ □ ▶ ◀ ━` are used for status and controls, never a check mark.

## Source map

| File | Role |
|---|---|
| `src/input.ts` | Input normalizer. Finds the real event envelope, resolves a missing `eventType` as a click only inside a recognized envelope from the container on screen, matches explicit double click, long press, release and scroll first, drops a long press within 400 ms of a click, and stamps every intent with the revision on screen when the event was received and the time that view was drawn. |
| `src/machine.ts` | Screen state machine. `step(state, action)` returns the next state and effects. Confirm needs a long press on the last page of a draft the client can show in full (known steps only, every reply target resolved) and sends only revision, hash and nonce. An intent stamped with an older view revision is dropped, and a confirming press that arrives within 700 ms of the view being drawn is ignored. |
| `src/pages.ts`, `src/text.ts` | Preview and card pages. Text is split on code points by UTF-8 bytes (at most 999 per container) and by estimated lines, so nothing required is cut off. |
| `src/view.ts`, `src/render.ts` | Screen to containers. The startup page is created once, `textContainerUpgrade` updates text, `rebuildPageContainer` is used only when the structure or the list rows change. Rebuilt pages get fresh container names, so a late text or list event from the old page cannot match. A refused startup page is retried and then replaced by a rebuild; the app starts either way. |
| `src/api.ts` | HTTP client typed with `contracts/api.types.ts`. Bearer token in the header only, `If-None-Match` with the version of the shown data, errors by stable code. |
| `src/storage.ts` | Device token and the item to reopen, kept with `bridge.setLocalStorage`. |
| `src/mic.ts`, `src/recording.ts`, `src/wav.ts` | Push-to-talk: glasses microphone only, 12 s soft and 15 s or 480000 byte hard limit, WAV built on the client. Audio stays in memory and is never logged. |
| `src/runtime.ts` | Connects the pure parts to the bridge, the network and the clock. |

Polling runs every 2 s and only for the active screen: the inbox on root and inbox, the item on the detail card, the proposal on the preview, the receipt until it is final, the pairing session while waiting.

## Late gestures

The long press that confirms arrives as a system event, which carries no container name, so fresh container names do not cover it. The guards for it are the view revision stamp (taken when the event is received, so it cannot tell that a gesture was made on the previous text), the 700 ms settle time after a view is drawn, the page reset to the first page whenever a draft is revised, and the rule that only the last page of a draft that was shown in full can confirm. A one-page preview has no reading step beyond the settle time. The server still checks revision, hash and nonce.

## Display limits

Text widths are an estimate. Only Latin and Cyrillic text was measured in the simulator. CJK, full-width forms and emoji use a conservative double width, and pages are cut by that estimate, so a page of wide glyphs holds fewer characters. The inbox, reply and target lists show at most 20 rows; the inbox header says how many more there are. A list item is at most 63 bytes.

## Background

After a foreground exit event (in any envelope) the app stops polling and drawing, keeps the microphone closed, and on the foreground enter event redraws and fetches the active screen once.

If a glasses display update does not complete, the app blocks further input and shows a `Display update failed` message in its WebView with a `Reload app` button. Reloading starts the app again and fetches current server state; it does not repeat a pending confirmation. If the host bridge is unavailable too, use EvenHub to close and reopen the app. Pair again only if the stored session is no longer available after reload.

## Voice

A long press on the detail card opens the glasses microphone, release stops it and uploads the WAV to `POST /v1/audio-turns`. The indicator reads `● REC 0:04`. The recording ends by itself at 12 s, the buffer never holds more than 480000 bytes, and the microphone is closed on any other gesture, on a screen change, on exit and when the app loses the foreground. When the server answers that speech recognition is not available, the app says so and shows the reply templates. Voice was not exercised in the simulator, because the simulator opens the host microphone. The real glasses microphone path (S4) is not run.

## API base

The API base is fixed at build time through `AGSEMO_API_BASE` (HTTPS, or HTTP for loopback and private-network hosts). It is baked into the bundle and becomes the only entry of the network whitelist in the packaged manifest. When unset, the placeholder `https://api.example.invalid` is used.

```
AGSEMO_API_BASE=https://api.example.org npm run pack
```

`npm run pack` writes the stamped manifest to `.build/app.json` and never edits `app.json`. It does not run the package ID availability check, which needs an Even Hub login (`evenhub pack -c`).

## Local checks

`npm run smoke` starts a Vite dev server, a stand-in for the pairing endpoint and the simulator, and checks three things on the final app: the startup page is created (S1, `createStartUpPageContainer` returns 0), one text change shows up in a `/api/screenshot/glasses` screenshot (S2), and one input from `/api/input` reaches the app handler (S3). The stand-in refuses the first pairing request, so the glasses show the offline text; it is then switched to answer, one click ("Click: try again") makes the app ask again, and the text changes to the pairing code. S2 compares the two screenshots pixel by pixel, S3 needs the `input click via ...` line of the app and the second pairing request. A double click on that screen must then reach `shutDownPageContainer(1)`. Evidence goes to `.smoke/` (`s2-before-input.png`, `s2-after-input.png`, `smoke-result.json`, the simulator log).

`npm run smoke:ui` starts the real server on a temporary SQLite file with a fake Telegram Bot API, a fake Notion API and a fake Claude Messages API (the real planner and the real Claude adapter talk to it, configured through `PLANNER_PROVIDER`, `PLANNER_API_KEY` and `PLANNER_API_BASE_URL`), a Vite dev server and the simulator, then drives the glasses through the simulator automation API. A small proxy between the app and the server counts requests, so "no write before the confirm gesture" is checked on the wire. It needs the root dependencies (`npm ci` in the repository root) and free ports, and it stops everything it starts. Screenshots of every screen are written to `.smoke/ui-*.png`, the console and request log to `.smoke/ui-console.txt` and `.smoke/ui-requests.txt`, and the result to `.smoke/ui-result.json`. No live service is involved, the microphone is never opened and all data is synthetic.

The simulator run checks the due date question and AI draft paths

For an unclear due date, the server answers `NEEDS_CLARIFICATION` and the app shows the `due_choice` screen

The run checks that no write occurs before confirmation, that a click answers "no due date", and that the final preview states `No due date will be set`

When drafting is available, the reply list shows an "AI draft" row

The run checks that the fake model receives one request, the preview shows the AI notice and claims, the reply page shows the drafted text and attribution, and one long press creates one Notion page and sends one Telegram reply before a `SUCCEEDED` receipt

The recorded 31-check result is historical evidence from the 21 November 2026 snapshot, documented in [docs/P0-PROTOCOL.md](../../docs/P0-PROTOCOL.md) (P0-11)

The date fixture was corrected in a later simulator update

On [`8fc6634`](https://github.com/agsemo/evenhub-agsemo/commit/8fc66347a564e7de6157c71c25eb48f4fd5c3a39), all 235 G2 tests passed with no skips, the basic smoke passed 6 of 6 checks and the UI smoke passed 31 of 31 checks

How the run is built, and why:

- It runs in six short simulator sessions (a new simulator window and page each), about 3 minutes in total. The simulator is a native window with a web view. In earlier single-session runs on a machine where that window was hidden or covered, the page's timers fired about once per second from the start and stopped completely about 80 seconds after load, while the server side was still correct. That matches a web view that is throttled and then suspended because its window is not visible; it did not reproduce on the machine of the final runs, so the cause is inferred, not proven, and the split into short sessions is a workaround for it, not a fix of a known fault. Each session now stays well under a minute, and the script reports the page age and the time since the last request if a wait ever times out.
- The simulator keeps no stored values between runs, so every new session starts unpaired and pairs again through the fake bot chat; the inbox, the items and a waiting draft come back from the server. Because of that, these runs do not exercise restoring a stored token or an in-progress draft on start; that is covered by unit tests with in-memory fakes. The check "new session never confirms a waiting draft" shows that a fresh session does not confirm a draft that is waiting on the server.
- The server runs on a clock the script moves forward by 121 seconds, so the 120 second draft expiry does not need a real two minute wait. The server expires the draft on its own and the glasses only show what it answers; the check still asserts that nothing is written.
- The Telegram client of the server has a 3 second timeout instead of 10 seconds (the 10 second production default and a real 120 second wait are therefore not run on the simulator), so a Bot API call that never answers ends `UNKNOWN` quickly. The outcome mapping is the same, and the check asserts that the reply was attempted once and not retried.
- A Telegram handoff stores no due date, so the script sets a synthetic due date on one stored item. The card and the preview of that item then show an absolute date with its zone (`DEFAULT_TIMEZONE` of the local server is `Europe/Berlin`).
- The long-reply screens use a display fixture: the proxy lengthens the Telegram text the glasses receive, and the server draft is not touched and is rejected.
- The server is configured with the fake planner for the whole run, so it reports AI drafting as available for every item. In sessions 1 to 5 the proxy removes that flag from the item answer (a display fixture), so the reply list there is the plain list of four templates and the template checks run unchanged; the check "reply list without AI drafting offers the templates only" asserts that list. That a server without a planner really omits the flag is shown by the server test "without a planner the item says so and an AI draft points to the templates" in `tests/e2e/ai-draft.test.ts`, not by this script. In session 6 the proxy leaves the answer alone, and the "AI draft" row comes from the server.
- The fake model answers with one scripted, valid draft that names the reply target the server issued for that item and its one evidence snippet. Nothing leaves the machine: the planner key is a made-up value, the base URL is a local port, and the run asserts that the fake received exactly one request.
- The item for the AI draft arrives as a sixth handoff just before session 6, so the inbox counts of the earlier sessions stay as they were.

## Screens

Simulator screenshots of the final build, produced by `npm run smoke:ui -- --docs` in a run where all 31 checks passed. They show synthetic data only; the pairing code is a short-lived code of a local run.

| Screen | Screenshot |
|---|---|
| Pairing | [ui-01-pairing.png](docs/screens/ui-01-pairing.png) |
| Root, empty | [ui-02-root-empty.png](docs/screens/ui-02-root-empty.png) |
| Inbox, empty | [ui-03-inbox-empty.png](docs/screens/ui-03-inbox-empty.png) |
| Root with items | [ui-04-root.png](docs/screens/ui-04-root.png) |
| Inbox list | [ui-05-inbox-list.png](docs/screens/ui-05-inbox-list.png) |
| Detail card with an absolute due date | [ui-06-detail.png](docs/screens/ui-06-detail.png) |
| Detail card, related Notion tasks | [ui-07-detail-related-tasks.png](docs/screens/ui-07-detail-related-tasks.png) |
| Detail card, evidence | [ui-09-detail-evidence.png](docs/screens/ui-09-detail-evidence.png) |
| Reply template list (the server offers no AI drafting) | [ui-10-templates.png](docs/screens/ui-10-templates.png) |
| Preview, page 1 (target and reply text) | [ui-11-preview-1.png](docs/screens/ui-11-preview-1.png) |
| Preview, last page (task title, absolute due date with timezone, confirm hint) | [ui-12-preview-last-due.png](docs/screens/ui-12-preview-last-due.png) |
| Receipt SUCCEEDED | [ui-13-receipt-succeeded.png](docs/screens/ui-13-receipt-succeeded.png) |
| Detail card of a long request (also shown again after the reject) | [ui-14-detail-long-request.png](docs/screens/ui-14-detail-long-request.png) |
| Due date question (`due_choice`: "Click: no due date", "Double click: back") | [ui-25-due-question.png](docs/screens/ui-25-due-question.png) |
| Long preview after the answer "no due date": pages 1, 2 and the last one (`No due date will be set`, confirm hint) | [ui-15](docs/screens/ui-15-preview-long-1.png), [ui-16](docs/screens/ui-16-preview-long-2.png), [ui-17](docs/screens/ui-17-preview-long-last.png) |
| Receipt PARTIAL (`Notion: created`, `Telegram: failed`) | [ui-19-receipt-partial.png](docs/screens/ui-19-receipt-partial.png) |
| Receipt UNKNOWN (`Telegram result unknown. Do not retry yet.`) | [ui-20-receipt-unknown.png](docs/screens/ui-20-receipt-unknown.png) |
| Detail card with a waiting draft (new session) | [ui-22-detail-waiting-draft.png](docs/screens/ui-22-detail-waiting-draft.png) |
| Expiry notice | [ui-23-notice-expired.png](docs/screens/ui-23-notice-expired.png) |
| Root before the exit | [ui-24-root.png](docs/screens/ui-24-root.png) |
| Reply list with the "AI draft" row first | [ui-26-reply-list-ai.png](docs/screens/ui-26-reply-list-ai.png) |
| AI draft preview, page 1 (the AI note and the claims) | [ui-27-ai-preview.png](docs/screens/ui-27-ai-preview.png) |
| AI draft preview, page 2 (target, drafted reply text and attribution) | [ui-28-ai-preview-reply.png](docs/screens/ui-28-ai-preview-reply.png) |
| Receipt SUCCEEDED after the AI draft | [ui-29-ai-receipt.png](docs/screens/ui-29-ai-receipt.png) |

`npm run smoke` (S2) on the final build: [smoke-s2-before-input.png](docs/screens/smoke-s2-before-input.png) shows the offline pairing screen, [smoke-s2-after-input.png](docs/screens/smoke-s2-after-input.png) the same screen after one click through `/api/input` (the code there comes from the stand-in pairing endpoint).

The numbers are the order of the screens in the run. Screens that repeat another one (the second related-tasks page, the first preview page again before the expiry, the long request's detail card after the reject) are not committed, hence the gaps. The root exit dialog has no screenshot: after `shutDownPageContainer(1)` the glasses page is gone and the exit dialog belongs to the host, so a capture is blank. The evidence for that step is the app log line `effect shutdown` and the simulator log line `ShutDownPageContainer`, both checked by the script (`.smoke/ui-console.txt`).

### What has no evidence

The committed screenshots do not show: pairing expired and failed, a draft that cannot be confirmed, the target picker, the recording indicator, and the busy and confirming screens. Restoring a stored token after a restart has no simulator evidence either, because the simulator keeps no stored values between sessions: a new session pairs again and shows the server state, and the waiting draft is not confirmed. The microphone path (S4), the measured 63-byte list item limit and the 7-line body limit have no stored evidence; the limits come from manual simulator runs. The run log records the intent kind and the envelope it came from (`sys`, `text` or `list`, with or without `eventType`), never a payload. The package ID availability check (`evenhub pack -c`) was not run.
