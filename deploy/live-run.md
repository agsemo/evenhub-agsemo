# Live run: from an empty server to the P0-04 evidence

One sitting, in this order. Each part says what to run, what you should see, what to do when it does not match, and
which issue gets the evidence. Everything that can be a command is a command; what only you can do (BotFather, the
Notion integration screen, the simulator gestures, screenshots) is marked **You**.

| Part | Issue | Evidence |
|---|---|---|
| 1 HOST-PREP | #4 | TLS and reboot output |
| 2 HOST-LIVE and S5 | #8 | check-host block, WebView console screenshot |
| 3 Telegram and S6 | #14 | S6 entry |
| 4 Live reply | #15 | message id of one test reply |
| 5 Notion and S7 | #16 | S7 entry, created page id |
| 6 P0-04 | #17 | `p0-04-report` entry, screenshots |
| 7 Log scan | #12 | `scan-logs` output |

## Before you start

You need: a VPS (Ubuntu 24.04) with an attached empty block volume, a DNS name you control, a Telegram account, a
Notion workspace you may write test data into, a machine with Node 24 and this repository for the glasses simulator, and
the G2 simulator (`apps/g2`, `npm ci` once).

On the VPS, check that Git is installed before cloning the repository:

```sh
git --version
```

If the command is missing, install Git from the distribution packages before continuing

Keep these in a password manager, never in an issue, a chat or a shell argument: the bot token, the webhook secret, the
Notion token. They only ever go into `/etc/agsemo/agsemo.env` (mode 600, root only), edited with `sudoedit`. Every
script below reads them from there with `node --env-file=/etc/agsemo/agsemo.env`, so none of them appears in your shell
history or on a command line. No script prints a secret. If a command's output looks like it holds one, stop and do not paste it.

Choose names now and use them throughout:

```sh
API_HOST=api.example.com          # your DNS name
VOLUME=/var/lib/agsemo            # where the block volume is mounted
RUN_ID=p0-04-$(date -u +%Y%m%d)   # one run id for the whole day, used in part 6
```

Two machines appear below. **[server]** is the VPS over SSH, **[laptop]** is your computer with the repository.

## 1. HOST-PREP (#4)

**[server]** Create the server, attach the volume, mount it at `$VOLUME` and make it permanent in `/etc/fstab`
([README](README.md) steps 1 and 2). Create the `A` record for `$API_HOST` ([README](README.md) step 3) and wait until
`dig +short $API_HOST` prints the server address. Then clone this repository on the server and run the script, first as a dry run:

```sh
git clone <repo-url> agsemo && cd agsemo
sudo bash deploy/provision.sh --dry-run $API_HOST $VOLUME | less
sudo bash deploy/provision.sh --firewall $API_HOST $VOLUME      # drop --firewall if SSH is not on port 22
```

It creates the `agsemo` user, checks that `$VOLUME` is a mount point on a different device than `/`, installs Node 24
and Caddy, puts the code under `/opt/agsemo`, writes `/etc/agsemo/agsemo.env` (mode 600, never overwritten when it
exists), installs the systemd unit and the Caddyfile, and starts both. Running it again is safe.

Expected end of the output:

```text
== Start
  agsemo answers on 127.0.0.1:8787 (healthz ok)
== Done
```

| If you see | Do |
|---|---|
| `... is not a mount point` or `same device as /` | The volume is not mounted there. Fix the mount and `/etc/fstab`, run again. Never "fix" this by creating the directory on the root disk. |
| `... does not resolve yet` | The DNS record is missing or has not propagated. Caddy cannot get a certificate until it does. |
| `caddy validate failed` | Run the command it prints and read the error. |
| `agsemo did not answer` | Read the log lines it prints, then `sudo systemctl status agsemo`. A configuration error names the variable. |

**[laptop]** Check the certificate and that something answers, without the product (`--prep-only`):

```sh
node scripts/check-host.ts check --api-base https://$API_HOST --prep-only
```

Expected:

```text
PASS  tls: trusted, TLSv1.3, issuer Let's Encrypt, valid until 2027-02-10 (77 days)
PASS  root: HEAD / answered HTTP 404
----- paste into issue #4 (HOST-PREP) -----
```

If `tls` fails with `CERT_...` or `TIMEOUT`: check DNS, that ports 80 and 443 are open at the provider's firewall too, and
`sudo journalctl -u caddy --since "10 minutes ago" --no-pager | tail -n 30` on the server.

**[server]** Reboot check of the volume. The first command writes a marker file that records the boot; the second one,
after the reboot, proves the volume came back with the file and that a reboot really happened:

```sh
sudo node /opt/agsemo/scripts/check-host.ts marker write --dir $VOLUME
sudo reboot
# log in again
sudo node /opt/agsemo/scripts/check-host.ts marker verify --dir $VOLUME
sudo systemctl is-active caddy agsemo
```

Expected after the reboot:

```text
PASS  marker 3c9e... is intact at /var/lib/agsemo/.reboot-marker
before reboot: marker 3c9e... written 2026-11-25T09:12:03.411Z, boot 5a1f0c2d...
after reboot:  marker 3c9e... read 2026-11-25T09:15:40.002Z, boot b7d44e91..., device differs from /
PASS  a reboot happened between the two readings and the marker survived on the volume.
active
active
```

`marker is missing` after the reboot means the volume was not mounted: fix `/etc/fstab`. `same boot` means you verified
before rebooting. `marker write` refuses to overwrite an existing marker (add `--force` only to start over).

**Evidence for #4:** paste the block between the `-----` lines of the `check-host` output, replace the line
`reboot check:` with the two output blocks of `marker write` and `marker verify`, and add provider, region and plan. The
status stays `HOST-PREP done`; the issue stays open until part 2 and part 3 have passed (B6).

## 2. HOST-LIVE and S5 (#8)

**[server]** First, the plain facts:

```sh
curl -sS https://$API_HOST/healthz
```

Expected: `{"status":"ok","time":"2026-11-25T09:20:11.532Z"}`. Nothing else is in the body.

**You** [laptop] Run the G2 app against the live API in the simulator. The app's API base is fixed at build time:

```sh
cd apps/g2
AGSEMO_API_BASE=https://$API_HOST npm run dev          # terminal 1
npm run simulate                                         # terminal 2
```

Do not open the microphone in the simulator (do not use push-to-talk): it opens the microphone of this computer.

Keep the simulator terminals in `apps/g2`

Run later laptop-side repository commands from the repository root, including `scripts/check-host.ts`; open a new terminal at the root or return with `cd ../..` before running them

The server does not know the WebView's origin yet, so it refuses the first request and writes the refused origin to its
log. **[server]** read it:

```sh
sudo journalctl -u agsemo -o cat --no-pager | grep origin_refused | tail -n 3
```

Expected, one line per refused request (an origin is not a secret):

```text
{"time":"2026-11-25T09:24:37.101Z","level":"warn","event":"http.origin_refused","origin":"http://localhost:5173","preflight":true,"method":"OPTIONS"}
```

The value `http://localhost:5173` above is an assumption about what the simulator page sends. Do not copy it: use
the value your own log shows. Copy the `origin` value exactly (scheme, host, port; no path, no slash, no wildcard). If
several different origins appear, use the one of the simulator page. Put it in the environment file and restart:

```sh
sudoedit /etc/agsemo/agsemo.env          # ALLOWLISTED_ORIGINS=<the origin from your log>
sudo systemctl restart agsemo
```

`ALLOWLISTED_ORIGINS` takes exact origins separated by commas. The packaged `.ehpk` can send a different origin than
the dev server; if you test the package later, read its origin the same way and add it.

**[laptop]** Run the server-side S5 checks with that origin:

```sh
node scripts/check-host.ts check --api-base https://$API_HOST --origin <the origin from your log> \
  --commit "$(ssh <server> cat /opt/agsemo/DEPLOYED_COMMIT)"
```

Expected: every line `PASS` (`tls`, `root`, `healthz`, `preflight`, `authorized-request`, `foreign-preflight`,
`foreign-request`) and exit code 0. A failing line says what differs. The usual one is
`preflight: ... allow-origin is missing`: the origin in `ALLOWLISTED_ORIGINS` is not exactly the one the browser sends.

**If the logged origin is `null`, or does not start with `http://` or `https://`** (a packaged WebView or a custom
scheme can send one), stop. The server accepts only exact `http` and `https` origins in `ALLOWLISTED_ORIGINS`, and
`check-host --origin` accepts the same, so such a value cannot be allowlisted today. Do not add a wildcard or `null`.
Record the logged value in #8 and report it as a client or server decision; continue with the other parts using the
simulator's `http` origin if it has one.

**You** The part no script can do, because it must come from the WebView: with the simulator running, open the page's
console or network view and look at the request list. Take one screenshot that shows the preflight (`OPTIONS`, 204)
followed by the real request (`POST /v1/pairing/sessions`, 201, JSON body). After pairing in part 3, the
`GET /v1/inbox` call carries the `Authorization` header and answers 200; the same screenshot may show it.

**Evidence for #8:** the block "paste into issue #8" of `check-host`, plus the screenshot. Write the S5 entry with date,
commit, environment and that evidence. B6 closes only together with the Telegram webhook check of part 3.

## 3. Telegram setup and S6 (#14)

**You** In Telegram, with BotFather: `/newbot`, pick a name, copy the token. Privacy Mode is on by default: leave it on
(`/setprivacy`, choose the bot, Enable). Create a test group, turn on Topics, create one topic for the test, and add
the bot to the group. Put the bot's token and a fresh webhook secret into the environment file:

```sh
openssl rand -hex 32                     # shows the new webhook secret once, copy it
sudoedit /etc/agsemo/agsemo.env          # add: TELEGRAM_BOT_TOKEN=<token>   and   TELEGRAM_WEBHOOK_SECRET=<secret>
```

**[server]** Identify the bot and learn its username:

```sh
cd /opt/agsemo
sudo node --env-file=/etc/agsemo/agsemo.env scripts/setup-telegram.ts --whoami
```

Expected:

```text
Bot: @your_bot_name (id 1234567890)
Privacy Mode: on (the bot sees only commands addressed to it and replies to it).
Put this in the server env file: TELEGRAM_BOT_USERNAME=your_bot_name
```

`WARNING: Privacy Mode is OFF`: do what the warning says, then remove and re-add the bot to the group.
`rejected with 401`: the token in the file is wrong, copy it again.

**You** In the test topic send `/handoff@your_bot_name hello synthetic request`. In a private chat with the bot send
`/start`. Nothing answers the group message yet: no webhook is set, so Telegram keeps the updates queued. **[server]**
read the ids from the queue (message text is never shown):

```sh
sudo node --env-file=/etc/agsemo/agsemo.env scripts/setup-telegram.ts --discover
```

Expected:

```text
chat -1001234567890  supergroup  "Your test group", topic ids 4, commands /handoff@your_bot_name
user 123456789  @your_username  seen in: chat -1001234567890, private chat
Candidate values for the server env file:
  TELEGRAM_ALLOWED_CHAT_ID=-1001234567890
  TELEGRAM_ALLOWED_THREAD_ID=4
  TELEGRAM_OWNER_USER_IDS=123456789
```

`Nothing to show`: the messages did not arrive; check that the bot is in the group and that the command names the bot.
`A webhook is active`: run `--delete-webhook`, send the messages again, then `--discover`.

Put those values into the environment file together with the mode, then restart. The webhook mode needs all of them:

```sh
sudoedit /etc/agsemo/agsemo.env
#   TELEGRAM_MODE=webhook
#   TELEGRAM_BOT_USERNAME=your_bot_name
#   TELEGRAM_ALLOWED_CHAT_ID=-1001234567890
#   TELEGRAM_ALLOWED_THREAD_ID=4
#   TELEGRAM_OWNER_USER_IDS=123456789
sudo systemctl restart agsemo
sudo journalctl -u agsemo -o cat --no-pager --since "1 minute ago" | tail -n 5
```

Expected: a line with `"event":"server.listening"` and `"telegramMode":"webhook"`. A configuration error is printed
instead, naming the variable.

Register the webhook. `--drop-pending` discards the discovery messages so the real S6 handoff starts clean:

```sh
sudo node --env-file=/etc/agsemo/agsemo.env scripts/setup-telegram.ts --drop-pending
```

Expected:

```text
Commands set: /start /pair /inbox /forget /handoff
Webhook set: https://api.example.com/v1/webhooks/telegram
Webhook info: url matches, pending updates 0, allowed_updates message, edited_message, callback_query, my_chat_member
Webhook check: ok. The secret token is registered (its value is not shown).
```

If it reports a delivery error, it may be old; send a new `/handoff` and run it again. If the error stays, check DNS,
the certificate and `journalctl -u agsemo`. The command can be run again at any time.

Check that the webhook secret never reaches the proxy log (README step 5); the command must print `0`:

```sh
sudo journalctl -u caddy --no-pager | grep -ci 'telegram-bot-api-secret-token'
```

**You** Complete S6 end to end:

1. In the private chat with the bot: `/start`, agree to the notice.
2. In the simulator the app shows a pairing code. In the private chat: `/pair <code>`. The bot answers that you are paired.
3. In the test topic: `/handoff@your_bot_name Please send the vendor checklist to Bob by Friday` (synthetic text only).
4. The simulator inbox shows one item. Open it: the detail card shows the request.

**[server]** The matching log line has no text, only the outcome:

```sh
sudo journalctl -u agsemo -o cat --no-pager --since "10 minutes ago" | grep telegram.update
```

Expected: `"event":"telegram.update","type":"message","status":"PROCESSED","reason":"handoff"`. A handoff from another group, or from a
user who has not agreed, shows `IGNORED` and a reason, and stores no text.

**Evidence for #14:** the S6 entry: date, commit, the simulator inbox screenshot, the `telegram.update` log line, the
`Webhook check: ok` output of setup-telegram. B6 can now be closed together with part 2.

## 4. Live reply (#15)

One real Telegram send to the test topic, with the template that only replies, so no Notion write is involved.

**You** Get explicit about this first: you are allowing one test message from the bot to the test topic. In the simulator:
open the item, click "reply", choose the template `Received`, read the preview (target topic, the exact text and its
attribution line), swipe to the last page and hold to confirm.

Expected on the glasses: a receipt screen with the line `Telegram: sent`. In the test topic: the bot's reply text with the visible
attribution, under the handoff message. Compare the two texts: they must be identical to the preview.

**[server]** The message id of the send, from the database (identifiers only):

```sh
cd /opt/agsemo
sudo -u agsemo node scripts/p0-04-report.ts --run-id live-reply-$(date -u +%Y%m%d) --db $VOLUME/agsemo.db \
  | sed -n '1,/^receipts/p'
```

It reports `status: FAIL` here, because this proposal has only the Telegram step; that is expected. What you need is the
`2. telegram.reply  SUCCEEDED  message id: ...` line and its link.

| If you see | Do |
|---|---|
| Receipt `FAILED` | Read the error code on the receipt. `TELEGRAM_FORBIDDEN` or a chat error: the bot was removed from the group, or the chat id is wrong. Nothing was sent, a new draft is safe. |
| Receipt `UNKNOWN` | The send may or may not have happened. Look in the topic. Do not send again until you know. |

**Evidence for #15:** the receipt screenshot, the message id and link, a screenshot of the reply in the topic.

## 5. Notion setup and S7 (#16)

**You** In Notion: create an internal integration (My integrations), copy its token. Create an empty page for the test,
share it with the integration (page menu, Connections), copy the page id from its URL (the 32 hex characters at the end).
Add the token to the environment file; the page id is not a secret and can go on the command line:

```sh
sudoedit /etc/agsemo/agsemo.env          # add: NOTION_TOKEN=<token>
```

**[server]** The setup script creates a database named `agsemo synthetic tasks` under that page, with the six properties
the server checks and a few synthetic tasks. It only creates; it never changes or deletes. Dry run first:

```sh
cd /opt/agsemo
sudo env NOTION_PARENT_PAGE_ID=<page id> node --env-file=/etc/agsemo/agsemo.env scripts/setup-notion.ts --dry-run
sudo env NOTION_PARENT_PAGE_ID=<page id> node --env-file=/etc/agsemo/agsemo.env scripts/setup-notion.ts
```

Expected end of the output:

```text
Schema check: ok.
Add these to your .env:
NOTION_DATA_SOURCE_ID=<id>
NOTION_PROJECT=Apollo
```

Put both values into the environment file. Run the setup only once: a second run would create a second database.
`HTTP 404 (object_not_found)`: the page is not shared with the integration. A failure after the database was created
tells you how many tasks exist; check the page in Notion before running again.

Read-only smoke first, then the one write:

```sh
sudo node --env-file=/etc/agsemo/agsemo.env scripts/smoke-notion.ts
sudo node --env-file=/etc/agsemo/agsemo.env scripts/smoke-notion.ts --write --run-id s7-$(date -u +%Y%m%d)
```

Expected: `Target: the live Notion API`, `Schema check: ok.`, `Query: 3 open task(s) for project Apollo.`, and for the second
command `Created page: <id>`. That page is the S7 test write, in your own test database; it is separate from the two
writes of part 6. If it ends with `UNKNOWN`, the script did not retry: look for the printed `RequestId` in the Notion
database by hand before running it again.

Restart the server so the startup schema check runs against the live data source:

```sh
sudo systemctl restart agsemo
sudo journalctl -u agsemo -o cat --no-pager --since "1 minute ago" | tail -n 5
```

Expected: `server.listening`. A mismatch stops the start with a message that names the property; nothing in Notion was changed.

**Evidence for #16:** the S7 entry: date, commit, Notion API version printed by the smoke, the query line, the created
page id and a screenshot of the page in the test database.

## 6. P0-04: live end to end (#17)

This is the only part that makes two real writes in one confirmed action: a Notion page and a Telegram reply. It runs
without any language model: `PLANNER_PROVIDER` stays `none` and the draft is the fixed template `Got it, add a task`.

**Permission gate.** Do not start before you have written down, in your notes or as an issue comment, this sentence with
real values: "I allow exactly two test writes in run `$RUN_ID`: one page in the Notion database `<name>` and one reply in
the Telegram topic `<name>`." The checks below decide only whether the evidence is complete; they do not grant anything.

Preconditions, each already shown above: parts 1 to 5 passed; the simulator is paired; `sudo grep '^PLANNER' /etc/agsemo/agsemo.env`
shows nothing active (the file is readable by root only, so `sudo` is required).

This P0-04 run checks its two confirmed writes and does not verify the daily pilot caps

Before a hosted demo or inviting participants, follow the confirmed-write budget and live checklist in [`judge-demo.md`](judge-demo.md), set both caps in the server environment, and verify the configured values

**You** Run it:

1. **[server]** Note how many steps have started so far (part 4 made one):

   ```sh
   sudo sqlite3 -readonly $VOLUME/agsemo.db "select count(*) from outbox_steps where started_at is not null"
   ```

2. In the test topic: `/handoff@your_bot_name Please send the vendor checklist to Bob by Friday` (a new synthetic handoff).
3. Simulator: inbox, open the new item, reply, template `Got it, add a task`. Read the preview pages. **Stop on the
   last page without confirming.** Run the count again: it must be unchanged (the write steps are created only by the
   confirm), and the Notion database must have no new page (AC3).
4. Hold to confirm on the last page. The receipt screen shows `Notion: created` and `Telegram: sent`. Take a screenshot
   of it. AC2 asks for both provider references on that screen: if it shows status lines only, say so in the evidence.
   The count is now 2 higher.

**[server]** Produce the protocol entry:

```sh
cd /opt/agsemo
sudo -u agsemo node scripts/p0-04-report.ts --run-id $RUN_ID --db $VOLUME/agsemo.db \
  --environment "VPS <provider>, https://$API_HOST, Notion test workspace, Telegram test group"
echo "exit=$?"
```

Expected (identifiers and timestamps only, no message text):

```text
P0-04 protocol entry
status: PASS (server side; the glasses and workspace checks below are still manual)
run id: p0-04-20261125
commit: 3df214d71bfaff5e2d6efdbe0d90e53e05e61d17
...
timeline (UTC):
  proposal created: 2026-11-25T14:02:11.120Z
  confirmed:        2026-11-25T14:03:40.552Z
  first write:      2026-11-25T14:03:40.791Z (239 ms after the confirm)
steps:
  1. notion.create_task  SUCCEEDED  page id: 3f2b8c1e-...
     link: https://www.notion.so/3f2b8c1e...
  2. telegram.reply  SUCCEEDED  message id: 52
     link: https://t.me/c/1234567890/52?thread=4
...
exit=0
```

Exit code 0 is `PASS` on the server side; 1 is `FAIL`; 2 means the report could not be made (message says why). Tick the
four manual lines: the screenshot of the glasses receipt shows both ids; open the Notion link and the Telegram link and
confirm both objects exist in the test workspace and the test topic.

| Result | Do |
|---|---|
| `FAIL ... started before the confirm` | A write happened before your confirm. Stop. Record `FAIL`, do not repeat the run, and look at the outbox code. |
| `state PARTIAL` | The Notion page exists, the Telegram reply failed. Never confirm the same draft again. Record `FAIL` with the error code the report shows. |
| `state UNKNOWN` | A step's outcome is not known. Look in Notion and in the topic yourself. Record what you found. Do not retry blindly. |
| `no finished proposal` | The confirm did not go through. Check the receipt screen and `journalctl -u agsemo`. |

If by the evening of 25.11 one confirmed action does not produce both objects, add no AI or voice work until it does
(the stop rule in #17).

**Evidence for #17:** the whole `p0-04-report` output with `status: PASS` or `FAIL`, the receipt screenshot, the two links.

## 7. Log scan (#12, AC4)

Now that a full run is in the journal, scan it for anything that must not be there: secrets, the values from the
environment file, the demo texts and long base64 runs that could be audio.

**[server]** Build a phrases file, one text per line. It stays on the server, outside the repository. The template
reply texts come from the code, so they cannot drift; you add the texts you typed or spoke yourself:

```sh
cd /opt/agsemo
node -e "import('./src/agsemo/packs/work/templates.ts').then((m) => m.listReplyTemplates().forEach((t) => console.log(t.replyText)))" \
  | sudo tee /root/demo-phrases.txt >/dev/null
sudoedit /root/demo-phrases.txt
# add one line per text you typed or said in the demo, for example:
# hello synthetic request
# Please send the vendor checklist to Bob by Friday
```

```sh
cd /opt/agsemo
sudo journalctl -u agsemo -o cat --no-pager --since "today" \
  | sudo node scripts/scan-logs.ts --env-file /etc/agsemo/agsemo.env --phrases-file /root/demo-phrases.txt
sudo journalctl -u caddy -o cat --no-pager --since "today" \
  | sudo node scripts/scan-logs.ts --env-file /etc/agsemo/agsemo.env --phrases-file /root/demo-phrases.txt
```

Expected, for each of the two:

```text
checked: 17 secret shapes, 3 of 14 env values (TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, NOTION_TOKEN), 6 phrase(s), base64 runs of 256+ characters
PASS: 412 line(s) scanned, no findings.
```

Exit code 0 is a pass. A finding prints the line number and the pattern name, never the text:

```text
line 87: phrase #1
FAIL: 1 finding(s) in 412 line(s). Matched text is not printed; open the line numbers in the source log.
```

To read line 87 yourself (do not paste it anywhere): `sudo journalctl -u agsemo -o cat --since today | sed -n '87p'`.
A finding is a defect in the log redaction: fix it, restart, repeat the run, scan again. `no input lines` means the
`journalctl` command printed nothing (wrong unit name or `--since`). Add `--env-all` to also check the long values of
non-secret variables.

**Evidence for #12:** both `checked:` and `PASS:` lines, with the date, and the P0-02 test names from `npm test`.

## Where each piece goes

| Evidence | Issue | Comes from |
|---|---|---|
| TLS line, `curl -I` equivalent, marker before and after | #4 | part 1: `check-host --prep-only`, `marker write`, `marker verify` |
| S5: preflight, healthz, foreign origin, WebView screenshot | #8 | part 2: `check-host check` block, screenshot |
| S6: inbox screenshot, `telegram.update` line, webhook check | #14 | part 3 |
| Reply message id, link, topic screenshot | #15 | part 4 |
| S7: page id, query line, API version | #16 | part 5 |
| P0-04 entry with `PASS` or `FAIL`, receipt screenshot | #17 | part 6: `p0-04-report` |
| Log scan result | #12 | part 7: `scan-logs` |

Public facts only go into issues: origins, ids of test objects, commits, dates. Never paste the environment file, a token,
`getWebhookInfo` output you have not checked, a database file or a log excerpt that contains message text.

## Undo and start over

| Want | Do |
|---|---|
| Stop receiving Telegram updates | `sudo node --env-file=/etc/agsemo/agsemo.env scripts/setup-telegram.ts --delete-webhook`, set `TELEGRAM_MODE=off`, restart |
| Use polling instead of the webhook | `--delete-webhook`, then `TELEGRAM_MODE=polling`. Never both for one bot. |
| Change an environment value | `sudoedit /etc/agsemo/agsemo.env`, `sudo systemctl restart agsemo` |
| Deploy a newer commit | `git pull` in the clone, `sudo bash deploy/provision.sh $API_HOST $VOLUME` again |
| Rotate a leaked token | Revoke it at the provider first (BotFather `/revoke`, Notion integration page), then put the new one into the file |
| Delete the test data | `/forget` in the private chat; the retention job clears the rest (texts after 24 hours, receipts after 7 days) |
