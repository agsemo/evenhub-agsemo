# Prior art: what existed before 23 November 2026

The official build period of the hackathon started on **23.11.2026 at 12:00 Dubai time (09:00 CET)**.

The initial application implementation was written on 20 and 21 November 2026, before the official build period began, including the original server, G2 client, tests and deployment files

Three later fixes were written during the official period and are listed separately below

The dates distinguish when work was written from when each commit was recorded

## What existed before the start

| Item | When | Where it is |
|---|---|---|
| Product specification and design notes | before 23.11.2026 | not published; no text from them is in this repository |
| Repository with a license file | 19.11.2026 | this repository, commit `b191083` |
| Logo assets (agsemo mark, light and dark SVG) | 19.11.2026 | `asset/`, commit `0cdc806` |
| Earlier Even Hub SDK smoke experiments | before 23.11.2026 | another, independent prototype. Its results were not reused as evidence for agsemo. |
| Initial agsemo implementation: contracts, core, adapters, server, G2 client, tests, scripts, deployment files | 20 and 21.11.2026 | this repository, initial implementation commits listed below |

[docs/P0-PROTOCOL.md](docs/P0-PROTOCOL.md) preserves the original verification snapshot and records the later local checks separately

## Commit history and work dates

The table separates the initial work completed before the build period from the three accepted fixes completed on 29 November

Commit dates are those recorded by git

The product source cutoff for this disclosure is [`8fc66347a564e7de6157c71c25eb48f4fd5c3a39`](https://github.com/agsemo/evenhub-agsemo/commit/8fc66347a564e7de6157c71c25eb48f4fd5c3a39)

| Commit | Date | What it is |
|---|---|---|
| [`b191083`](https://github.com/agsemo/evenhub-agsemo/commit/b191083d927241a51c57087037dc6eb45a7d7a4d) | 2026-11-19 19:55 +01:00 | Initial commit adds the MIT license file, with no code |
| [`0cdc806`](https://github.com/agsemo/evenhub-agsemo/commit/0cdc806e9951b05c2b916d32d4daab9c8a52183e) | 2026-11-19 20:03 +01:00 | The two agsemo mark SVG files in `asset/`, with no code |
| [`ab4d389`](https://github.com/agsemo/evenhub-agsemo/commit/ab4d3899ed7fdb3e248e07aa00576b0842c15013) | 2026-11-20 17:47 +02:00 | First code: API contracts and JSON schemas, proposal core, server skeleton with SQLite migrations, first Telegram and Notion adapter files, valid and invalid fixtures, CI workflow, `.env.example` |
| [`0142c45`](https://github.com/agsemo/evenhub-agsemo/commit/0142c45baeb4eb3894e96483cb57c9c141aa57a1) | 2026-11-20 22:42 +02:00 | The P0 loop on local fakes (pairing, consent, handoff, proposals, outbox worker, receipts, retention, `/forget`) and the G2 client with its simulator smoke scripts |
| [`20132ab`](https://github.com/agsemo/evenhub-agsemo/commit/20132ab8ed024d05b912c1968e8be55cd138f690) | 2026-11-20 23:24 +02:00 | Reliable simulator smoke run, screenshots of the final build, bundle scan for keys |
| [`3df214d`](https://github.com/agsemo/evenhub-agsemo/commit/3df214d71bfaff5e2d6efdbe0d90e53e05e61d17) | 2026-11-20 23:26 +02:00 | Two more screenshots from the final smoke run (docs only) |
| [`f52b5a5`](https://github.com/agsemo/evenhub-agsemo/commit/f52b5a55410a530e21922f249a6f5ccaecf32020) | 2026-11-21 00:52 +02:00 | AI drafting (Claude Messages API, OpenRouter backup, Whisper), due date resolution, live-run scripts and runbooks, `.ehpk` verification |
| [`d1e600b`](https://github.com/agsemo/evenhub-agsemo/commit/d1e600bc240b99d2a64c35cf4a7ce5fe41e2177e) | 2026-11-21 00:54 +02:00 | Shell script fix flagged by shellcheck in the provisioning script |
| [`25853a6`](https://github.com/agsemo/evenhub-agsemo/commit/25853a667b8779494afd48f5a9c70cb79ca476b8) | 2026-11-21 01:44 +02:00 | Documentation snapshot, final simulator run notes and notices |
| [`a9132ef`](https://github.com/agsemo/evenhub-agsemo/commit/a9132ef9b054d4f2418186b96f77b48f0783124a) | 2026-11-21 01:46 +02:00 | P0 protocol records tested commit and CI run |
| [`732e206`](https://github.com/agsemo/evenhub-agsemo/commit/732e206fdf9d7b50d3c588b07ea2f7f70565c9f5) | 2026-11-21 09:51 +01:00 | Persistent daily write quotas and related server, G2 and end-to-end tests |
| [`37e8723`](https://github.com/agsemo/evenhub-agsemo/commit/37e87238e4efed2861fad234e7588f3ecfbcdf3b) | 2026-11-29 | End-to-end fixture date correction |
| [`9448bc0`](https://github.com/agsemo/evenhub-agsemo/commit/9448bc0e4951ad522fd48148a6eed26b627bf708) | 2026-11-29 | Retention cleanup correction |
| [`8fc6634`](https://github.com/agsemo/evenhub-agsemo/commit/8fc66347a564e7de6157c71c25eb48f4fd5c3a39) | 2026-11-29 | G2 simulator due-date fixture correction |

The history through the source cutoff contains fourteen commits

The initial application code was written before the official period, and the three listed fixes were written during it

The original README, prior-art disclosure, notices and P0 documents were written on 21 November, before the start

The documentation updates on 29 November record the fixes and current local results, while the source cutoff remains the immutable commit linked above

## Live run: 29 November 2026

Source commit [`4ac9e23`](https://github.com/agsemo/evenhub-agsemo/commit/4ac9e23c0e52d8c1dbe85b9e74c7969c263ffe7a) was deployed at [https://agsemo.ever-guild.net](https://agsemo.ever-guild.net)

The live P0-04 run created one Notion page and sent one Telegram reply after an authorized confirmation through the Even Hub simulator

The [dated protocol entry](docs/P0-PROTOCOL.md#live-p0-04-run-29-november-2026) records the template flow and its limits

This live result does not change the dates of the initial implementation or the three fixes listed above

## Further work after the source cutoff: 29 November 2026

The source cutoff above remains [`8fc6634`](https://github.com/agsemo/evenhub-agsemo/commit/8fc66347a564e7de6157c71c25eb48f4fd5c3a39)

The following later changes and demonstrations were recorded on 29 November

- Commit [`ad0663c`](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628) changed Telegram replies to require the reviewed source message and refuse a standalone send if that message is unavailable
- Local tests cover the refusal and partial result
- The live rerun kept the source message, so deletion between preview and confirmation was not tested against Telegram
- The strict-reply source was deployed and used for a live template rerun with the Even Hub simulator and real Telegram and Notion
- The [P0 protocol](docs/P0-PROTOCOL.md#live-p0-04-rerun-on-ad0663c-29-november-2026) records source message 390, reply 391 and the returned Notion page ID
- A separate 105-second [recorded demo](docs/P0-PROTOCOL.md#live-demo-recording-29-november-2026) used the same deployed source and records source message 393, reply 394 and its Notion page ID
- These were operator-run simulator demonstrations, not tests on physical glasses
- Commit [`ec0458f`](https://github.com/agsemo/evenhub-agsemo/commit/ec0458fc32b9988ad18eca9292269c09fdeeeada) updated the G2 development dependency Vite from 5.4.21 to 6.4.5 and the resolved esbuild version from 0.21.5 to 0.25.12

These later changes and demonstrations are disclosed separately from the pre-build implementation and the three earlier fixes

Their dates do not determine whether reuse of the pre-build work is allowed by the competition rules

No organizer determination is recorded here

## What remains unverified

- AI and STT provider access
- Operation on physical G2 glasses
- Host-reboot persistence; the run used the persistent root disk without a separate volume
- These dates record the work history and do not determine whether competition rules permit reuse of pre-start material
