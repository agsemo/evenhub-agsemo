#!/usr/bin/env bash
# Idempotent setup of a fresh Ubuntu 24.04 VPS for agsemo: service user, data volume check, Node 24, Caddy, the app
# under /opt/agsemo, the environment file, the systemd unit and the Caddyfile. Run as root. Safe to run again.
#
#   sudo bash deploy/provision.sh [--dry-run] [--firewall] [--no-start] [--app-src DIR] [--port N] <domain> <volume-path>
#
#   <domain>       DNS name of the API origin, for example api.example.com (its A record must point at this server)
#   <volume-path>  mount point of the persistent volume that holds the SQLite file, for example /var/lib/agsemo
#
#   --dry-run      print what would be done and change nothing (no root needed)
#   --firewall     also allow ports 22, 80 and 443 with ufw and enable it (assumes SSH listens on 22)
#   --no-start     install everything but do not start the agsemo service
#   --app-src DIR  the checkout to install (default: the repository this script is in)
#   --port N       the port the Node process listens on, behind Caddy (default 8787)
#
# No secret is read, written or printed by this script. The environment file is created once, with mode 600, outside
# the volume; tokens and keys are added to it by hand (deploy/live-run.md). An existing environment file is never
# overwritten.

set -Eeuo pipefail

SERVICE_USER=agsemo
APP_DIR=/opt/agsemo
ENV_DIR=/etc/agsemo
ENV_FILE=$ENV_DIR/agsemo.env
UNIT_FILE=/etc/systemd/system/agsemo.service
CADDYFILE=/etc/caddy/Caddyfile
CADDY_DROPIN_DIR=/etc/systemd/system/caddy.service.d
CADDY_DROPIN=$CADDY_DROPIN_DIR/agsemo.conf

DRY_RUN=0
FIREWALL=0
NO_START=0
APP_SRC=
PORT=8787
DOMAIN=
VOLUME=

usage() {
  sed -n '2,/^$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

log() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() {
  printf 'provision: %s\n' "$*" >&2
  exit 1
}

# Runs a command, or prints it in a dry run.
run() {
  if ((DRY_RUN)); then
    printf '  would run:'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# Runs a shell snippet (a pipeline), or prints it in a dry run.
run_sh() {
  if ((DRY_RUN)); then
    printf '  would run: %s\n' "$1"
  else
    bash -c "$1"
  fi
}

# write_file PATH MODE OWNER:GROUP [show]   (content on stdin)
# Writes the file only when the content differs. In a dry run it prints the target, and the content when `show` is given.
write_file() {
  local path=$1 mode=$2 owner=$3 show=${4:-} tmp
  if ((DRY_RUN)); then
    printf '  would write %s (mode %s, owner %s)\n' "$path" "$mode" "$owner"
    if [[ $show == show ]]; then sed 's/^/    | /'; else cat >/dev/null; fi
    return 0
  fi
  tmp=$(mktemp "${path}.XXXXXX")
  cat >"$tmp"
  chmod "$mode" "$tmp"
  chown "$owner" "$tmp"
  if [[ -f $path ]] && cmp -s "$tmp" "$path"; then
    rm -f "$tmp"
    chmod "$mode" "$path"
    chown "$owner" "$path"
    log "  unchanged: $path"
  else
    mv "$tmp" "$path"
    log "  wrote: $path"
  fi
}

parse_args() {
  local positional=()
  while (($#)); do
    case $1 in
      --dry-run) DRY_RUN=1 ;;
      --firewall) FIREWALL=1 ;;
      --no-start) NO_START=1 ;;
      --app-src)
        (($# >= 2)) || die '--app-src needs a directory'
        APP_SRC=$2
        shift
        ;;
      --port)
        (($# >= 2)) || die '--port needs a number'
        PORT=$2
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      -*) die "unknown option: $1 (see --help)" ;;
      *) positional+=("$1") ;;
    esac
    shift
  done
  ((${#positional[@]} == 2)) || die 'expected two arguments: <domain> <volume-path> (see --help)'
  DOMAIN=$(printf '%s' "${positional[0]}" | tr '[:upper:]' '[:lower:]')
  VOLUME=${positional[1]}

  local domain_re='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$'
  [[ $DOMAIN =~ $domain_re ]] || die "<domain> must be a DNS name such as api.example.com, got: $DOMAIN"
  local path_re='^/[A-Za-z0-9._/-]*[A-Za-z0-9_-]$'
  [[ $VOLUME =~ $path_re ]] || die "<volume-path> must be an absolute path without spaces or a trailing slash, got: $VOLUME"
  [[ $VOLUME != *..* ]] || die '<volume-path> must not contain ".."'
  case $VOLUME in
    /etc | /etc/* | /opt/agsemo | /opt/agsemo/* | /usr | /usr/* | /bin | /sbin | /lib | /boot | /boot/* | /proc | /proc/* | /sys | /sys/* | /dev | /dev/* | /run | /run/*)
      die "<volume-path> $VOLUME is not a place for a persistent volume mount"
      ;;
  esac
  local port_re='^[0-9]{4,5}$'
  [[ $PORT =~ $port_re ]] || die '--port must be a number between 1024 and 65535'
  PORT=$((10#$PORT))
  ((PORT >= 1024 && PORT <= 65535)) || die '--port must be a number between 1024 and 65535'

  if [[ -z $APP_SRC ]]; then
    APP_SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
  fi
}

check_preconditions() {
  step 'Preconditions'
  if ((EUID != 0)); then
    if ((DRY_RUN)); then warn 'not running as root: fine for a dry run, a real run needs root'; else die 'run as root (sudo bash deploy/provision.sh ...)'; fi
  fi

  local id='' version=''
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    id=$(. /etc/os-release && printf '%s' "${ID:-}")
    # shellcheck disable=SC1091
    version=$(. /etc/os-release && printf '%s' "${VERSION_ID:-}")
  fi
  if [[ $id == ubuntu && $version == 24.04 ]]; then
    log "  OS: Ubuntu $version"
  elif ((DRY_RUN)); then
    warn "this is not Ubuntu 24.04 (found: ${id:-unknown} ${version:-}); a real run would stop here"
  else
    die "this script is for Ubuntu 24.04, found: ${id:-unknown} ${version:-}"
  fi

  local required=(package.json package-lock.json apps/server/src/main.ts deploy/agsemo.service deploy/Caddyfile)
  local file
  for file in "${required[@]}"; do
    [[ -f $APP_SRC/$file ]] || die "$APP_SRC does not look like the agsemo repository: $file is missing (use --app-src)"
  done
  log "  app source: $APP_SRC"
  log "  domain: $DOMAIN, volume: $VOLUME, port: $PORT"
  if ! getent ahosts "$DOMAIN" >/dev/null 2>&1; then
    warn "$DOMAIN does not resolve yet. Create the A record first, or Caddy cannot obtain a certificate."
  else
    log "  DNS: $DOMAIN -> $(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u | paste -sd' ' -)"
  fi
}

# The data directory must be the mounted persistent volume, never a directory on the root disk.
check_volume() {
  step "Data volume $VOLUME"
  local problem=''
  if [[ ! -d $VOLUME ]]; then
    problem="$VOLUME does not exist. Attach the volume, format it once and mount it there (deploy/README.md, step 2)."
  elif ! command -v mountpoint >/dev/null 2>&1 || ! mountpoint -q "$VOLUME"; then
    problem="$VOLUME is not a mount point. Mount the persistent volume there first (deploy/README.md, step 2)."
  elif [[ $(stat -c %d "$VOLUME" 2>/dev/null || echo a) == "$(stat -c %d / 2>/dev/null || echo b)" ]]; then
    problem="$VOLUME is on the same device as /. The volume is not mounted there."
  fi
  if [[ -n $problem ]]; then
    if ((DRY_RUN)); then
      warn "a real run would stop here: $problem"
      return 0
    fi
    die "$problem"
  fi
  log "  mounted: $(findmnt -no SOURCE,FSTYPE "$VOLUME" 2>/dev/null || echo 'yes')"
  if ! findmnt --fstab --mountpoint "$VOLUME" >/dev/null 2>&1; then
    warn "$VOLUME is mounted but not listed in /etc/fstab. It may be missing after a reboot: add the volume UUID to /etc/fstab (deploy/README.md, step 2)."
  fi
}

install_packages() {
  step 'Base packages'
  run apt-get update
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg rsync sqlite3 bind9-dnsutils debian-keyring debian-archive-keyring apt-transport-https
}

node_major() {
  command -v node >/dev/null 2>&1 || {
    echo 0
    return
  }
  node --version | sed -E 's/^v([0-9]+)\..*/\1/'
}

install_node() {
  step 'Node.js 24 (NodeSource apt repository)'
  if (($(node_major) >= 24)); then
    log "  already installed: $(node --version) at $(command -v node)"
    return 0
  fi
  run install -d -m 0755 /etc/apt/keyrings
  run_sh "curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg"
  run chmod 0644 /etc/apt/keyrings/nodesource.gpg
  run_sh "echo \"deb [arch=\$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main\" > /etc/apt/sources.list.d/nodesource.list"
  run apt-get update
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
  if ((!DRY_RUN)); then
    (($(node_major) >= 24)) || die "Node 24 or newer is required, found: $(node --version 2>/dev/null || echo none)"
    [[ $(command -v node) == /usr/bin/node ]] || warn "node is at $(command -v node), the unit expects /usr/bin/node: edit ExecStart in $UNIT_FILE"
    log "  installed: $(node --version)"
  fi
}

install_caddy() {
  step 'Caddy (official apt repository)'
  if command -v caddy >/dev/null 2>&1; then
    log "  already installed: $(caddy version 2>/dev/null | head -n1)"
    return 0
  fi
  run_sh "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg"
  run_sh "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' -o /etc/apt/sources.list.d/caddy-stable.list"
  run chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  run apt-get update
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
}

setup_user_and_volume() {
  step "Service user $SERVICE_USER and data directory"
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    log "  user exists: $SERVICE_USER"
  else
    run useradd --system --home-dir "$VOLUME" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  run chown "$SERVICE_USER:$SERVICE_USER" "$VOLUME"
  run chmod 0700 "$VOLUME"
  # The unit refuses to start without this file, so an unmounted volume can never be written to by mistake.
  # The data directory belongs to the service user, so a link planted there must never be followed as root.
  if [[ -L $VOLUME/.volume-marker ]]; then
    die "$VOLUME/.volume-marker is a symbolic link. Remove it and run this script again."
  elif [[ -e $VOLUME/.volume-marker ]]; then
    log "  marker exists: $VOLUME/.volume-marker"
  else
    run_sh "set -C; printf 'agsemo-volume %s\\n' \"\$(date -u +%Y-%m-%dT%H:%M:%SZ)\" > '$VOLUME/.volume-marker'"
    run chown -h "$SERVICE_USER:$SERVICE_USER" "$VOLUME/.volume-marker"
    run chmod 0600 "$VOLUME/.volume-marker"
  fi
}

install_app() {
  step "Application code in $APP_DIR"
  run install -d -m 0755 -o root -g root "$APP_DIR"
  run rsync -a --delete --chown=root:root --chmod=D755,F644 \
    --exclude=/.git/ --exclude=/.github/ --exclude='node_modules/' --exclude=/apps/g2/ --exclude=/.env --exclude=/data/ \
    --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' --exclude=/.build/ --exclude=/dist/ --exclude=/DEPLOYED_COMMIT \
    "$APP_SRC/" "$APP_DIR/"
  # Production dependencies only, from the lockfile, without install scripts.
  if ((DRY_RUN)); then
    log "  would run: (cd $APP_DIR && npm ci --omit=dev --ignore-scripts)"
  else
    (cd "$APP_DIR" && npm ci --omit=dev --ignore-scripts)
    node --input-type=module -e "await import('node:sqlite')" || die 'this Node build has no node:sqlite'
  fi

  # Record which commit is deployed, for scripts/p0-04-report.ts and scripts/check-host.ts.
  local commit=''
  if command -v git >/dev/null 2>&1; then
    commit=$(git -c safe.directory='*' -C "$APP_SRC" rev-parse HEAD 2>/dev/null || true)
    if [[ -n $commit ]] && [[ -n $(git -c safe.directory='*' -C "$APP_SRC" status --porcelain 2>/dev/null || true) ]]; then
      warn "the checkout has uncommitted changes: DEPLOYED_COMMIT names $commit, not the exact tree"
    fi
  fi
  if [[ -n $commit ]]; then
    printf '%s\n' "$commit" | write_file "$APP_DIR/DEPLOYED_COMMIT" 0644 root:root
  else
    log '  no git checkout: DEPLOYED_COMMIT is not written (pass --commit to the scripts that ask for it)'
  fi
}

render_env() {
  cat <<EOF
# agsemo server environment. Read by systemd as root (EnvironmentFile), mode 0600, outside the data volume.
# Plain KEY=value lines: no quotes, no "export". Provider secrets are added by hand, never by provision.sh.
# Every variable is documented in .env.example in the repository.
HOST=127.0.0.1
PORT=$PORT
PUBLIC_API_BASE=https://$DOMAIN
TRUST_PROXY=true
DATABASE_PATH=$VOLUME/agsemo.db
LOG_LEVEL=info
# The exact Origin of the G2 WebView. Start empty, read the origin from the log line of the first refused request
# (journalctl -u agsemo -o cat | grep origin_refused), put it here without a wildcard and restart the service.
ALLOWLISTED_ORIGINS=
TELEGRAM_MODE=off
# Added by hand during the live run, see deploy/live-run.md:
# TELEGRAM_BOT_TOKEN=
# TELEGRAM_WEBHOOK_SECRET=
# TELEGRAM_BOT_USERNAME=
# TELEGRAM_ALLOWED_CHAT_ID=
# TELEGRAM_ALLOWED_THREAD_ID=
# TELEGRAM_OWNER_USER_IDS=
# NOTION_TOKEN=
# NOTION_DATA_SOURCE_ID=
# NOTION_PROJECT=
EOF
}

setup_env_file() {
  step "Environment file $ENV_FILE"
  run install -d -m 0755 -o root -g root "$ENV_DIR"
  if [[ -e $ENV_FILE ]]; then
    log '  exists: left untouched (never overwritten), permissions enforced'
    run chown root:root "$ENV_FILE"
    run chmod 0600 "$ENV_FILE"
    if ! grep -qxF "PUBLIC_API_BASE=https://$DOMAIN" "$ENV_FILE" 2>/dev/null; then
      warn "PUBLIC_API_BASE in $ENV_FILE is not https://$DOMAIN: check it"
    fi
    if ! grep -qxF "DATABASE_PATH=$VOLUME/agsemo.db" "$ENV_FILE" 2>/dev/null; then
      warn "DATABASE_PATH in $ENV_FILE is not $VOLUME/agsemo.db: the database must live on the volume"
    fi
  else
    render_env | write_file "$ENV_FILE" 0600 root:root show
  fi
}

install_unit() {
  step "systemd unit $UNIT_FILE"
  # The unit names /var/lib/agsemo for the volume. Rewrite it when the volume is mounted elsewhere.
  local unit
  unit=$(sed "s#/var/lib/agsemo#$VOLUME#g" "$APP_SRC/deploy/agsemo.service")
  printf '%s\n' "$unit" | write_file "$UNIT_FILE" 0644 root:root
  if ((DRY_RUN)); then
    log "  lines of the unit that name the volume:"
    printf '%s\n' "$unit" | grep -E "^[A-Za-z]+=.*$VOLUME" | sed 's/^/    | /' || true
  fi
  if ((!DRY_RUN)); then
    systemctl daemon-reload
    systemd-analyze verify "$UNIT_FILE" || warn 'systemd-analyze verify reported problems with the unit (see above)'
  else
    log '  would run: systemctl daemon-reload; systemd-analyze verify (warnings only)'
  fi
}

install_caddy_config() {
  step "Caddy configuration for $DOMAIN"
  if [[ -f $CADDYFILE ]] && ! cmp -s "$APP_SRC/deploy/Caddyfile" "$CADDYFILE" && ((!DRY_RUN)); then
    local backup
    backup="$CADDYFILE.bak-$(date -u +%Y%m%dT%H%M%SZ)"
    cp -a "$CADDYFILE" "$backup"
    log "  previous Caddyfile saved as $backup"
  fi
  run install -d -m 0755 "$(dirname "$CADDYFILE")"
  write_file "$CADDYFILE" 0644 root:root <"$APP_SRC/deploy/Caddyfile"
  run install -d -m 0755 "$CADDY_DROPIN_DIR"
  printf '[Service]\nEnvironment=API_HOST=%s\nEnvironment=PORT=%s\n' "$DOMAIN" "$PORT" | write_file "$CADDY_DROPIN" 0644 root:root show
  if ((DRY_RUN)); then
    log '  would run: systemctl daemon-reload; API_HOST and PORT set, caddy validate --config /etc/caddy/Caddyfile'
  else
    systemctl daemon-reload
    API_HOST=$DOMAIN PORT=$PORT caddy validate --config "$CADDYFILE" >/dev/null 2>&1 \
      || die "caddy validate failed. Run: API_HOST=$DOMAIN PORT=$PORT caddy validate --config $CADDYFILE"
    log '  caddy validate: ok'
  fi
}

setup_firewall() {
  ((FIREWALL)) || {
    log 'Firewall: not changed (pass --firewall to allow 22, 80 and 443 with ufw)'
    return 0
  }
  step 'Firewall (ufw): inbound 22, 80 and 443 only'
  run apt-get install -y ufw
  run ufw default deny incoming
  run ufw allow 22/tcp
  run ufw allow 80/tcp
  run ufw allow 443/tcp
  run ufw --force enable
}

start_services() {
  step 'Start'
  run systemctl enable caddy
  run systemctl restart caddy
  run systemctl enable agsemo
  if ((NO_START)); then
    log '  --no-start: agsemo is enabled but not started'
    return 0
  fi
  run systemctl restart agsemo
  if ((DRY_RUN)); then
    log "  would wait up to 30 s for http://127.0.0.1:$PORT/healthz"
    return 0
  fi
  local i
  for i in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
      log "  agsemo answers on 127.0.0.1:$PORT (healthz ok)"
      return 0
    fi
    sleep 1
  done
  journalctl -u agsemo -n 30 --no-pager -o cat || true
  die "agsemo did not answer on 127.0.0.1:$PORT within 30 s. See the log lines above (systemctl status agsemo)."
}

summary() {
  step 'Done'
  if ((DRY_RUN)); then
    log 'Dry run complete: nothing was changed.'
    return 0
  fi
  cat <<EOF
Next, in this order (details: deploy/live-run.md):
  1. Reboot check of the volume:
       sudo node $APP_DIR/scripts/check-host.ts marker write --dir $VOLUME
       sudo reboot
       sudo node $APP_DIR/scripts/check-host.ts marker verify --dir $VOLUME
  2. From your computer, with this checkout:
       node scripts/check-host.ts check --api-base https://$DOMAIN --prep-only
  3. After the G2 WebView has called the API once, read its origin:
       journalctl -u agsemo -o cat | grep origin_refused
EOF
}

main() {
  parse_args "$@"
  if ((DRY_RUN)); then log 'DRY RUN: nothing is changed. Every line below says what a real run would do.'; fi
  check_preconditions
  check_volume
  install_packages
  install_node
  install_caddy
  setup_user_and_volume
  install_app
  setup_env_file
  install_unit
  install_caddy_config
  setup_firewall
  start_services
  summary
}

# Run main only when executed, so the functions can be sourced and tested.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
