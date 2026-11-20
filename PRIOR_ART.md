# Prior art: what existed before 23 November 2026

The official build period of the hackathon started on **23.11.2026 at 12:00 Dubai time (09:00 CET)**.

**All code in this repository was written on 20 and 21 November 2026, before that start.** This was the team's decision.
It means that none of the code can be counted as written during the build period. We state it here so that judges can
weigh it. Nothing below is meant to make it smaller than it is: the server, the G2 client, the tests and the deployment
files are all pre-start work.

## What existed before the start

| Item | When | Where it is |
|---|---|---|
| Product specification and design notes | before 23.11.2026 | not published; no text from them is in this repository |
| Repository with a license file | 19.11.2026 | this repository, commit `b191083` |
| Logo assets (agsemo mark, light and dark SVG) | 19.11.2026 | `asset/`, commit `0cdc806` |
| Earlier Even Hub SDK smoke experiments | before 23.11.2026 | another, independent prototype. Its results were not reused as evidence for agsemo. |
| All agsemo code: contracts, core, adapters, server, G2 client, tests, scripts, deployment files | 20 and 21.11.2026 | this repository, commits listed below |

The checks and results that matter for judging are recorded in [docs/P0-PROTOCOL.md](docs/P0-PROTOCOL.md) and were run
on the code in this repository.

## Every commit of this repository

Dates are the commit dates as recorded by git, in the local time of the machine that made the commit (UTC+01:00 on
19.11.2026, UTC+02:00 on 20 and 21.11.2026). Run `git log --format='%h %ad %s' --date=iso-strict` to check them.

| Commit | Date | What it is |
|---|---|---|
| `b191083` | 2026-11-19 19:55 +01:00 | Initial commit: the MIT license file. No code. |
| `0cdc806` | 2026-11-19 20:03 +01:00 | The two agsemo mark SVG files in `asset/`. No code. |
| `ab4d389` | 2026-11-20 17:47 +02:00 | First code: API contracts and JSON schemas, proposal core, server skeleton with SQLite migrations, first Telegram and Notion adapter files, valid and invalid fixtures, CI workflow, `.env.example`. |
| `0142c45` | 2026-11-20 22:42 +02:00 | The P0 loop on local fakes (pairing, consent, handoff, proposals, outbox worker, receipts, retention, `/forget`) and the G2 client with its simulator smoke scripts. |
| `20132ab` | 2026-11-20 23:24 +02:00 | Reliable simulator smoke run, screenshots of the final build, bundle scan for keys. |
| `3df214d` | 2026-11-20 23:26 +02:00 | Two more screenshots from the final smoke run (docs only). |
| `f52b5a5` | 2026-11-21 00:52 +02:00 | AI drafting (Claude Messages API, OpenRouter backup, Whisper), due date resolution, live-run scripts and runbooks, `.ehpk` verification. |
| `d1e600b` | 2026-11-21 00:54 +02:00 | Shell script fix flagged by shellcheck in the provisioning script. |

These are the eight commits up to `d1e600b`. Two of them (19.11.2026) hold no code. The six others (20 and 21.11.2026)
hold all of it. The documentation files ([README.md](README.md), this file, [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md),
[docs/P0-PROTOCOL.md](docs/P0-PROTOCOL.md), [docs/MANUAL-CHECKLIST.md](docs/MANUAL-CHECKLIST.md)) were also written on
21.11.2026, before the start. They are not in the commit table because they were not committed when it was written, and
a later commit date for them says nothing about when they were written.

## What is not claimed

- No live result exists yet. Everything that needs a real Telegram, Notion, Claude, OpenRouter or Whisper account, a
  deployed host or physical glasses is `NOT_RUN` in the protocol.
- The tests ran on local fake servers and in the Even Hub simulator 0.9.5. The simulator is not the hardware.
- Anything done during the build period will appear as later commits with their own dates, and this table will be
  extended with them.
