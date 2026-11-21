# Invited judge demo and pilot

This is a closed, operator-invited demo. Anonymous self-service registration is not implemented. Do not publish pairing codes or share a bearer token. An operator invites each tester, identifies the isolated destinations before consent, and pairs participants one at a time.

## Isolated destinations and access

Use a dedicated Telegram bot, one test group and topic, and a dedicated Notion data source for this demo. Do not point the bot or integration at team conversations or a working database. The server must be configured with the exact `TELEGRAM_ALLOWED_CHAT_ID`, `TELEGRAM_ALLOWED_THREAD_ID`, and `NOTION_DATA_SOURCE_ID` for those test destinations. Keep Telegram Privacy Mode enabled.

Set `TELEGRAM_OWNER_USER_IDS` to the exact comma-separated Telegram numeric user IDs invited to own the configured group binding. Do not use a broad or guessed list. This allowlist does not create separate group bindings or inboxes: the first owner retains the binding. Run participants sequentially; the next owner does not take over automatically, even when listed. Complete the previous session and its `/forget` flow before pairing the next participant.

Keep provider tokens and webhook secrets only in the server's root-only environment file. Do not put message text, tokens, pairing codes, or bearer credentials in pilot notes or logs.

## Confirmed-write budget

Set `DEMO_DAILY_WRITE_LIMIT` for the database-wide daily cap and `DEMO_PRINCIPAL_DAILY_WRITE_LIMIT` for the per-principal daily cap. Each accepts a strict integer from `0` through `100000`; `0` disables that cap. For an invited pilot, the recommended starting values in `.env.example` are `12` global and `4` per principal. Both caps disabled preserve the existing behavior.

The budget counts external-action steps reserved when a proposal is confirmed. A full Notion-plus-Telegram loop reserves two steps; a reply-only proposal reserves one. The same accounting applies to template and AI proposals. Proposal creation and AI calls do not consume write budget. Counts use the current UTC date and reset on the next UTC day. Reservations persist across process restarts and are not refunded for failed, unknown, or skipped steps after confirmation. A valid replay costs nothing.

The global and principal caps are enforced together with confirmation and outbox insertion in one database transaction. An exhausted cap returns HTTP 429 `RATE_LIMITED`; it must leave no outbox rows, consume no confirmation nonce, change no proposal state, and partially consume neither budget. Accounting stores no user message text or provider tokens and is retained for seven days. `/forget` removes that principal's accounting, including soft tombstones, while preserving the global aggregate. A new profile can therefore have a fresh personal budget, but the database-wide cap remains in force as protection against profile churn.

## Local rehearsal

Rehearse on local fakes and a temporary database; this is not live acceptance and creates no provider evidence. From the repository root:

```sh
npm run demo:local
```

The demo script uses local fakes and needs no provider account. Its configuration is fixed in the script: it does not load the demo quota environment variables. Exercise the quota paths using the dedicated fake-provider test suite:

```sh
node --test --test-isolation=none tests/e2e/demo-quota.test.ts
```

Those tests supply the quota configuration directly, exercise accepted and rejected confirmations, and inspect fake destinations. Set both demo caps explicitly (for example `12` and `4`) in the actual server environment before a hosted demo. Do not use real provider credentials for rehearsal.

## Live checklist

Live checks require a provisioned host and explicit approval for the synthetic external actions. Follow [`live-run.md`](live-run.md) in order; do not treat this document as evidence that any gate has passed.

1. Confirm the dedicated host, persistent volume, DNS and TLS using the HOST-PREP steps in [`live-run.md`](live-run.md). Record only actual resource facts.
2. Configure the dedicated bot/group/topic and Notion data source above, exact owner IDs, and both daily caps. Keep secrets in `/etc/agsemo/agsemo.env` with root-only permissions.
3. Run the live HOST-LIVE/S5 and Telegram/S6 checks from [`live-run.md`](live-run.md), then the Notion/S7 smoke and approved P0-04 loop. Verify the actual destination objects and perform the specified log scan before inviting testers.
4. Invite up to three participants individually, explain the destination and the write budget, obtain consent, and use sequential pairing. Stop on partial/unknown results or a wrong destination; do not retry blindly.
5. Record actual participant observations only in the private pilot sheet. After each run, offer `/forget`, verify the intended cleanup, then prepare pairing for the next participant.

The command sequence and evidence locations are in [`live-run.md`](live-run.md): HOST-PREP uses `provision.sh --dry-run` before provisioning and `check-host.ts`; HOST-LIVE uses `curl` for `/healthz` and `check-host.ts check`; Telegram setup uses `setup-telegram.ts`; Notion setup and checks use `setup-notion.ts` and `smoke:notion`; the integrated run uses `p0-04-report`. Execute commands with the actual host and origin values from the live environment, as described there. A local rehearsal, healthy `/healthz`, or this checklist does not establish live S5/S6/S7/P0-04 or pilot completion.
