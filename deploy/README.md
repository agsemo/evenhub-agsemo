# Hosting runbook

Part of the [agsemo repository](../README.md)

At 09:33 UTC on 29 November 2026, source commit [`ad0663c`](https://github.com/agsemo/evenhub-agsemo/commit/ad0663c872f2502d3ddf4206ffab75ca1a406628) was deployed at [https://agsemo.ever-guild.net](https://agsemo.ever-guild.net), HTTPS, the root page, `/healthz` and CORS checks passed

The running adapter hash matches the tested source, a fresh SQLite backup passed integrity checks before the switch and application record counts were preserved

The previous release remains available for rollback, dependencies and the G2 package are unchanged

The [live P0-04 record](../docs/P0-PROTOCOL.md#live-p0-04-run-29-november-2026) documents Telegram and Notion writes on the previous release [`4ac9e23`](https://github.com/agsemo/evenhub-agsemo/commit/4ac9e23c0e52d8c1dbe85b9e74c7969c263ffe7a), the missing-source reply scenario has not been rerun against real Telegram on the current release

The live deployment used the existing isolated Docker and Caddy route; no other service was restarted

The deployed host uses its persistent root disk, free-space pressure was resolved before this deployment

No separate volume was attached and host-reboot persistence has not been tested

API-only restart and the backup integrity and scratch-restore checks passed

This runbook keeps the setup steps for reference and for future hosts

The current live host is not evidence that the separate-volume or reboot steps below have passed

Fast path: [live-run.md](live-run.md) is the ordered procedure for a complete live sitting (HOST-PREP, HOST-LIVE and S5,
Telegram and S6, the live reply, Notion and S7, the P0-04 run and the log scan) with the commands and evidence locations

[provision.sh](provision.sh) does steps 4, 5 and 9 below in one idempotent run on a fresh Ubuntu 24.04
server (`sudo bash deploy/provision.sh --dry-run <api-host> /var/lib/agsemo` shows what it would do). The manual steps
stay here as the reference for what the script does.

The live origin is [https://agsemo.ever-guild.net](https://agsemo.ever-guild.net)

Commands below use placeholders where another host-specific value is needed

Do not put keys,
tokens or the contents of `agsemo.env` into an issue, a chat or a backup

## HOST-PREP and HOST-LIVE

| Status | What it proves | What closes it |
|---|---|---|
| HOST-PREP partial | HTTPS, DNS, root page, health and CORS checks passed; the host uses the root disk and reboot persistence is unverified | The separate-volume and host-reboot checks below remain open |
| HOST-LIVE passed through simulator | Live CORS checks and P0-04 passed through Even Hub simulator `0.9.5`; one real Notion page and Telegram reply were confirmed | See the [live P0-04 record](../docs/P0-PROTOCOL.md#live-p0-04-run-29-november-2026); physical G2 remains untested |

DNS, HTTPS, root-page and `/healthz` checks passed on the live origin

They do not prove that storage survives a host reboot

The live CORS and P0-04 results are recorded separately above

Keep HOST-PREP partial until a separate volume survives an actual host reboot

## 1. Server

- Pick a VPS with a Linux image that has systemd (Debian or Ubuntu LTS assumed below), at least 1 vCPU and 1 GB RAM,
  a public IPv4 address, and the ability to attach a separate block volume.
- Create a non-root admin user with SSH key login, disable password login, and keep root login off.
- Firewall: allow inbound 22, 80 and 443 only. Port 80 is needed for the certificate challenge and the redirect to HTTPS.
  The Node port is never opened.

```sh
sudo ufw default deny incoming
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

Record: provider name, region, plan, server name. These are decisions for the issue, not secrets.

## 2. Persistent volume

Attach a block volume to the server in the provider console, then format it once and mount it at `/var/lib/agsemo`.
Replace `<device>` with the device the provider shows (check with `lsblk`). Formatting erases the device: run `mkfs`
only on a new, empty volume.

```sh
lsblk
sudo mkfs.ext4 /dev/<device>
sudo mkdir -p /var/lib/agsemo
sudo blkid /dev/<device>          # note the UUID
echo 'UUID=<uuid> /var/lib/agsemo ext4 defaults,nofail 0 2' | sudo tee -a /etc/fstab
sudo mount -a
findmnt /var/lib/agsemo           # must list the volume, not the root disk
```

Create the marker file on the volume. The systemd unit refuses to start without it, so a missing mount can never make
the service write to the root disk.

```sh
echo "agsemo-volume $(date -u +%Y-%m-%dT%H:%M:%SZ)" | sudo tee /var/lib/agsemo/.volume-marker
cat /var/lib/agsemo/.volume-marker
```

Record: the volume path (`/var/lib/agsemo`) and the marker contents.

## 3. DNS

Choose the API host name yourself (a name in a zone you control). Create an `A` record (and `AAAA` if the server has
IPv6) from `<api-host>` to the server address. Keep the TTL low until everything is verified.

```sh
dig +short <api-host>             # must print the server address
```

`PUBLIC_API_BASE` is the full HTTPS origin without a path: `https://<api-host>`. No trailing slash. It must match the
`network` whitelist entry in the app manifest exactly, wildcards are not supported there.

## 4. Caddy

`provision.sh` does this step and step 5. By hand, install Caddy from its official apt repository (Debian, Ubuntu):

```sh
sudo apt install --yes debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo chmod o+r /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install caddy
```

## 5. Caddy configuration

The Caddyfile reads the host name and port from the environment, so no domain is written into the repository.

```sh
sudo install -m 0644 deploy/Caddyfile /etc/caddy/Caddyfile
sudo mkdir -p /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=API_HOST=<api-host>\nEnvironment=PORT=8787\n' | sudo tee /etc/systemd/system/caddy.service.d/agsemo.conf
sudo systemctl daemon-reload
sudo API_HOST=<api-host> PORT=8787 caddy validate --config /etc/caddy/Caddyfile
sudo systemctl restart caddy
sudo journalctl -u caddy --since "5 minutes ago" --no-pager | tail -n 30
```

If `caddy validate` fails with an error about a block or a directive that cannot be a site address, `API_HOST` is empty:
the site line `{$API_HOST} {` then reads as a global options block. Set it as shown above and rerun.

The log should show a certificate being obtained for `<api-host>`. `PORT` must equal the `PORT` you will set in
`/etc/agsemo/agsemo.env` (8787 is the default in `.env.example`).

The access log leaves out request headers on purpose, because the Telegram webhook secret travels in a header. After the
first webhook call (HOST-LIVE) check that no header leaked into the journal; the command must print `0`:

```sh
sudo journalctl -u caddy --no-pager | grep -ci 'telegram-bot-api-secret-token'
```

Caddy's `request_body` limit (`max_size 21MB`) must stay at or above the larger of `BODY_LIMIT_BYTES` (at most 10 MB) and
`AUDIO_BODY_LIMIT_BYTES` (at most 20 MB) in `agsemo.env`. Raise it before raising either application limit beyond that.

The deployed Caddy configuration passed the live HTTPS and CORS checks

The `caddy validate` command remains part of the setup procedure for a future host

## 6. TLS check

With no product code running, Caddy answers `502 Bad Gateway` because nothing listens on the upstream. That is expected
in HOST-PREP. What matters is a trusted certificate and a completed handshake.

```sh
curl -I https://<api-host>/
curl -sS -o /dev/null -w 'verify=%{ssl_verify_result} http=%{http_code} tls=%{ssl_version}\n' https://<api-host>/
```

Acceptance: the first command prints a status line (not a certificate error), and `verify=0` in the second means the
certificate chain was trusted. Do not use `-k` or `--insecure`. Attach both outputs to issue #4. They contain no secrets.

If the certificate fails: check `dig`, that ports 80 and 443 are open at the provider firewall as well, and
`journalctl -u caddy`.

## 7. Reboot check for the volume

`node scripts/check-host.ts marker write --dir /var/lib/agsemo` before the reboot and `marker verify` after it do the
same check and also prove that a reboot happened (the boot id changed). By hand:

```sh
cat /var/lib/agsemo/.volume-marker      # copy this output
findmnt /var/lib/agsemo
sudo reboot
```

After the server is back (log in again):

```sh
cat /var/lib/agsemo/.volume-marker      # must be identical to the copied output
findmnt /var/lib/agsemo                 # the volume is mounted again
sudo systemctl is-active caddy          # active
curl -sS -o /dev/null -w 'verify=%{ssl_verify_result} http=%{http_code}\n' https://<api-host>/
```

Attach the before and after output to issue #4.

## 8. Record the result in issue #4

For a future host, post one comment after the preparation checks pass

The current host remains HOST-PREP partial until reboot persistence is verified

Use this template:

```text
HOST-PREP done
provider: <name>, region: <region>, plan: <plan>
PUBLIC_API_BASE=https://<api-host>
volume path: /var/lib/agsemo (marker file survived reboot, output attached)
curl -I output: <attached>
date: <YYYY-MM-DD>, owner: <name>
```

The deployed origin is [https://agsemo.ever-guild.net](https://agsemo.ever-guild.net), and the live CORS and P0-04 results are recorded in the [protocol](../docs/P0-PROTOCOL.md#live-p0-04-run-29-november-2026)

The separate-volume and host-reboot checks remain unverified; do not treat the live HTTPS checks as evidence that the host survives a reboot

Never paste into the issue: `agsemo.env`, any key or token, `getWebhookInfo` output that contains a secret, or a
database file. `PUBLIC_API_BASE` is not a secret.

## 9. Reference systemd service setup

These steps describe a systemd deployment option for a future host

The live deployment used the existing Docker and Caddy route instead, so this systemd setup was not part of the live run

```sh
# Node.js 24 from a source you trust, for example the official tarball from nodejs.org with its checksum verified.
node --version                                   # v24 or newer
command -v node                                  # adjust ExecStart in the unit if this is not /usr/bin/node

sudo useradd --system --home-dir /var/lib/agsemo --shell /usr/sbin/nologin agsemo
sudo chown agsemo:agsemo /var/lib/agsemo
sudo chmod 0700 /var/lib/agsemo

sudo mkdir -p /opt/agsemo /etc/agsemo
# Put the code in /opt/agsemo, then install production dependencies only:
cd /opt/agsemo && sudo npm ci --omit=dev

sudo touch /etc/agsemo/agsemo.env
sudo chown root:root /etc/agsemo/agsemo.env
sudo chmod 0600 /etc/agsemo/agsemo.env
sudoedit /etc/agsemo/agsemo.env
```

Start from `.env.example`. Values that matter for the server:

```text
HOST=127.0.0.1
PORT=8787
PUBLIC_API_BASE=https://<api-host>
TRUST_PROXY=true
TELEGRAM_MODE=webhook
TELEGRAM_ALLOWED_CHAT_ID=<negative id of the one allowed group>
TELEGRAM_OWNER_USER_IDS=<comma-separated Telegram user ids that may own the group binding; required when Telegram is on>
ALLOWLISTED_ORIGINS=<the Origin actually observed from the G2 WebView, exact, no wildcard>
DATABASE_PATH=/var/lib/agsemo/agsemo.db
```

The file is read by systemd as root, not by a shell, so the service user needs no access to it: write `KEY=value` lines
without quotes or `export`. Keep it outside the
volume and outside every backup. `TRUST_PROXY=true` is correct only because Caddy is the single proxy in front.

```sh
sudo install -m 0644 deploy/agsemo.service /etc/systemd/system/agsemo.service
sudo systemd-analyze verify /etc/systemd/system/agsemo.service
sudo systemctl daemon-reload
sudo systemd-analyze security agsemo.service --no-pager | tail -n 5
sudo systemctl enable --now agsemo
sudo systemctl status agsemo --no-pager
ss -ltn | grep 8787                              # must show 127.0.0.1:8787 and no other address
curl -sS https://<api-host>/healthz
journalctl -u agsemo --since "10 minutes ago" --no-pager | tail -n 30
```

This systemd unit was not used for the live deployment and remains unvalidated on a real host

If it fails to start or Node exits on a system call, relax the hardening first: remove `SystemCallFilter=@system-service`, then `ProcSubset=pid` and `ProtectProc=invisible`, one at a time, reload and retry

The unit runs as the unprivileged `agsemo` user, with `Restart=on-failure`, a read-only filesystem except the volume,
no capabilities and a restricted syscall set. After `systemctl enable`, the service comes back after a reboot by itself.

Telegram webhook registration and the S5 and S6 checks belong to HOST-LIVE. Register the webhook with
`node --env-file=/etc/agsemo/agsemo.env scripts/setup-telegram.ts`, which reads the token and the secret from the
environment file (never from arguments, never printed), sets the commands and the webhook with the update types the
server handles, and checks the result. Never paste the response of `getWebhookInfo` into an issue without checking it for
secrets.

The live CORS run passed for the configured simulator origin and rejected a foreign origin

A physical G2 WebView origin was not tested; verify it separately before using physical glasses

```sh
sudo journalctl -u agsemo -o cat --no-pager | grep origin_refused | tail -n 3
```

`node scripts/check-host.ts check --api-base https://<api-host> --origin <that origin>` verifies preflight, a foreign origin and `/healthz` for a future deployment

## 10. Backups without API keys

Daily SQLite backups are enabled with three-day retention

The backup after the confirmed write passed integrity verification and a scratch restore, recovering 16 tables with zero foreign-key errors

Backups remain on the same root disk and do not protect against disk loss

What is backed up: the SQLite database only. Keys live in `/etc/agsemo/agsemo.env`, which is outside the volume and is
never copied. Provider keys can be re-issued, so keep them in a password manager, not in a backup.

```sh
sudo apt install --yes sqlite3
sudo install -d -m 0700 -o agsemo -g agsemo /var/backups/agsemo
sudo -u agsemo sqlite3 /var/lib/agsemo/agsemo.db ".backup '/var/backups/agsemo/agsemo-$(date -u +%Y%m%dT%H%M%SZ).db'"
sudo find /var/backups/agsemo -name 'agsemo-*.db' -mtime +3 -delete
```

Notes:

- `.backup` is safe while the service runs. Do not copy the `.db` file with `cp`: with WAL mode the `-wal` file holds
  recent writes.
- A backup holds whatever the database holds at that moment: message text for up to the retention window (24 hours by
  default) and content-free receipts for up to 7 days. Keep backups short-lived (the command above deletes after 3 days),
  store them on an encrypted or access-restricted location, and treat a restore as a way to resurrect data a user may
  have asked to forget. After a restore, let the retention job run before opening the service.
- Check a backup: `sqlite3 <backup> "PRAGMA integrity_check;"` prints `ok`.
- Only the service may write to `agsemo.db`. A second `agsemo` process on the same file refuses to start (a lock socket
  `agsemo.db.lock` sits next to the database), and any other writer, such as a hand-run `sqlite3` session that changes data,
  blocks the whole service until it finishes. Reading with `.backup` is fine.
- Run the backup from a systemd timer or cron entry as your own decision. This runbook does not choose an off-site target.

## Troubleshooting

| Symptom | Check |
|---|---|
| `curl` certificate error | DNS record, ports 80 and 443 open at the firewall and the provider, `journalctl -u caddy` |
| `caddy validate` fails on the site address | `API_HOST` is empty in the validate command or in the caddy service environment |
| `502` after HOST-LIVE | `systemctl status agsemo`, `ss -ltn`, that Caddy `PORT` equals the application `PORT` |
| Service refuses to start | `journalctl -u agsemo`; the marker file missing means the volume is not mounted |
| Client addresses all identical in logs | `TRUST_PROXY=true` missing, or a second proxy in front of Caddy |
| WebView request blocked, `origin_refused` in the log | `ALLOWLISTED_ORIGINS` does not hold exactly the logged origin (scheme, host and port, no slash, no wildcard). Edit the file, restart, run `scripts/check-host.ts check` |
| `marker verify` says the marker is missing | The volume is not mounted at that path after the reboot: `findmnt`, `/etc/fstab` |
| `413` from Caddy | the body is larger than Caddy's `max_size` (21MB). It must be at or above `BODY_LIMIT_BYTES` and `AUDIO_BODY_LIMIT_BYTES`; check both in `agsemo.env` |

## Provider gate

Provider and speech-to-text checks are in [providers.md](providers.md).
