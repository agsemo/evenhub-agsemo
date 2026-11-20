# agsemo G2 client

Even Hub app for the Even Realities G2 glasses. It is a standalone package, not part of the root workspace.

```
npm ci
npm run dev        # Vite dev server on :5173
npm run simulate   # simulator against the dev server
npm run smoke      # headless simulator smoke of the scaffold, evidence in .smoke/
npm run smoke:ui   # every screen and the P0-11 checks against a local server, evidence in .smoke/ui-*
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

## Voice

A long press on the detail card opens the glasses microphone, release stops it and uploads the WAV to `POST /v1/audio-turns`. The indicator reads `● REC 0:04`. The recording ends by itself at 12 s, the buffer never holds more than 480000 bytes, and the microphone is closed on any other gesture, on a screen change, on exit and when the app loses the foreground. When the server answers that speech recognition is not available, the app says so and shows the reply templates. Voice was not exercised in the simulator, because the simulator opens the host microphone. The real glasses microphone path (S4) is not run.

## API base

The API base is fixed at build time through `AGSEMO_API_BASE` (HTTPS, or HTTP for loopback and private-network hosts). It is baked into the bundle and becomes the only entry of the network whitelist in the packaged manifest. When unset, the placeholder `https://api.example.invalid` is used.

```
AGSEMO_API_BASE=https://api.example.org npm run pack
```

`npm run pack` writes the stamped manifest to `.build/app.json` and never edits `app.json`. It does not run the package ID availability check, which needs an Even Hub login (`evenhub pack -c`).

## Local checks

`npm run smoke:ui` starts the real server on a temporary SQLite file with a fake Telegram Bot API and a fake Notion API, a Vite dev server and the simulator, then drives the glasses through the simulator automation API. A small proxy between the app and the server counts requests, so "no write before the confirm gesture" is checked on the wire. It needs the root dependencies (`npm ci` in the repository root) and free ports, and it stops everything it starts. Screenshots of every screen are written to `.smoke/ui-*.png`, the console and request log to `.smoke/ui-console.txt` and `.smoke/ui-requests.txt`, and the result to `.smoke/ui-result.json`. No live service is involved.

### What the local run does not cover

The `.smoke/ui-*` screenshots are a partial set. They do not show: pairing expired and failed, the offline state, a detail card with a waiting draft, a draft that cannot be confirmed, the target picker, the recording indicator, the busy and confirming screens, and a preview page with an absolute due date. Restart restore in the simulator, the microphone path, the measured 63-byte list item limit and the 7-line body limit have no stored evidence either; the limits come from manual simulator runs. The run log records the intent kind and the envelope it came from (`sys`, `text` or `list`, with or without `eventType`), never a payload. The package ID availability check (`evenhub pack -c`) was not run.
