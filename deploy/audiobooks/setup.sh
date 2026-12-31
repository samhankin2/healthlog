#!/bin/bash
#
# Audiobookshelf and its watch add-on on the HealthLog VPS. Run as root on the
# box; safe to re-run, which is also how to update.
#
#   sudo bash setup.sh --check          report memory, disk and Docker; change nothing
#   sudo bash setup.sh                  install, or update
#   sudo bash setup.sh site NAME PORT   publish https://NAME.<ip>.sslip.io -> 127.0.0.1:PORT
#
# What it does:
#   1. checks memory, disk and that ports 13378 and 18081 are free
#   2. installs Docker from Ubuntu's own packages if it is missing
#   3. starts Audiobookshelf and the watch add-on on 127.0.0.1 only
#   4. creates your admin account and the library BEFORE the site is public:
#      a fresh Audiobookshelf lets the first visitor claim the admin account
#   5. adds books.<ip>.sslip.io and watch.<ip>.sslip.io as /etc/caddy/sites/books.caddy and
#      watch.caddy. Nothing else is touched; a new file is taken out again if Caddy or
#      HealthLog stops answering
#
# Never touches /opt/healthlog, /var/lib/healthlog or the healthlog service.
#
# Environment: PUBLIC_IP (default: read from the live Caddyfile), ABS_MEMORY
# (default 768m) and WATCH_AUDIO (auto, m4a or mp3; default auto). The last two
# are remembered.
#
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_DIR="/opt/audiobooks"
BOOKS_DIR="/srv/audiobooks"
STATE_DIR="/var/lib/audiobookshelf"
OWNER="ubuntu"
PORT="13378"
WATCH_DIR="/var/lib/audiobooks-watch"
WATCH_PORT="18081"
ABS="http://127.0.0.1:${PORT}"
WATCH="http://127.0.0.1:${WATCH_PORT}"
CADDYFILE="/etc/caddy/Caddyfile"
SITES_DIR="/etc/caddy/sites" # imported by HealthLog's Caddyfile, one file per site
MIN_DISK_MB=3000
MIN_MEM_MB=400

die() { echo "ERROR: $*" >&2; exit 1; }
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
# Our own container on that port, healthy or not: re-running must be able to fix it.
ours() { [ -n "$(docker ps -q --filter "name=^$1\$" 2>/dev/null)" ]; }
ok() { curl -fsS --max-time 5 -o /dev/null "$1" 2>/dev/null; }

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash $0"

public_ip() {
  local ip="${PUBLIC_IP:-}"
  if [ -z "$ip" ] && [ -f "$CADDYFILE" ]; then
    ip="$(sed -nE 's/^healthlog\.([0-9]+(\.[0-9]+){3})\.sslip\.io.*/\1/p' "$CADDYFILE" | head -n 1)"
  fi
  [[ "$ip" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "no public IP found in $CADDYFILE - re-run with PUBLIC_IP=<ip>"
  printf '%s' "$ip"
}

# HealthLog as the outside world sees it: through Caddy, with its real
# certificate, but without leaving the box.
healthlog_public() {
  local host
  host="healthlog.$(public_ip).sslip.io"
  curl -fsS --max-time 5 -o /dev/null --resolve "${host}:443:127.0.0.1" "https://${host}/api/health" 2>/dev/null
}

# --- Caddy ------------------------------------------------------------------
# Add one site, or leave everything exactly as it was.
add_site() {
  local name="$1" port="$2" host site healthlog_up=0
  [[ "$name" =~ ^[a-z0-9-]+$ ]] || die "site name must be lower-case letters, digits or -"
  [[ "$port" =~ ^[0-9]+$ ]] || die "port must be a number"
  [ -f "$CADDYFILE" ] || die "$CADDYFILE not found - run deploy/bootstrap.sh first"
  host="${name}.$(public_ip).sslip.io"

  site="$SITES_DIR/${name}.caddy"
  if [ -f "$site" ] || grep -qE "^${host//./\\.}[[:space:]]*\{" "$CADDYFILE"; then
    echo "$host is already set up - leaving it alone"
    return 0
  fi
  grep -qF "import $SITES_DIR/" "$CADDYFILE" || die "$CADDYFILE does not import $SITES_DIR - install HealthLog's deploy/Caddyfile first"

  healthlog_public && healthlog_up=1
  cat > "$site" <<SITE
# Added by healthlog deploy/audiobooks/setup.sh
${host} {
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		-Server
	}
	# No access log on purpose: Audiobookshelf puts sign-in tokens in some URLs.
	reverse_proxy 127.0.0.1:${port}
}
SITE

  if ! caddy validate --adapter caddyfile --config "$CADDYFILE" >/dev/null 2>&1; then
    rm -f "$site"
    die "Caddy rejected the new site - removed it, nothing restarted"
  fi

  # restart, not reload: the admin API is off (see deploy/Caddyfile).
  systemctl restart caddy || true
  sleep 2
  if [ "$healthlog_up" = 1 ]; then
    for _ in 1 2 3 4 5 6 7 8; do healthlog_public && break; sleep 1; done
  fi
  if ! systemctl is-active --quiet caddy || { [ "$healthlog_up" = 1 ] && ! healthlog_public; }; then
    rm -f "$site"
    systemctl restart caddy || true
    die "Caddy or HealthLog stopped answering - removed $site again"
  fi
  echo "published https://${host} ($site)"
}

if [ "${1:-}" = "site" ]; then
  [ "$#" -eq 3 ] || die "usage: setup.sh site NAME PORT"
  add_site "$2" "$3"
  exit 0
fi

# Keeps earlier choices when the script is re-run.
env_get() { [ ! -f "$STACK_DIR/.env" ] || sed -n "s/^$1=//p" "$STACK_DIR/.env" | head -n 1; }
write_env() {
  local memory audio
  memory="${ABS_MEMORY:-$(env_get ABS_MEMORY)}"
  audio="${WATCH_AUDIO:-$(env_get WATCH_AUDIO)}"
  [[ "${audio:-auto}" =~ ^(auto|m4a|mp3)$ ]] || die "WATCH_AUDIO must be auto, m4a or mp3"
  printf 'ABS_UID=%s\nABS_GID=%s\nABS_MEMORY=%s\nWATCH_AUDIO=%s\n' \
    "$(id -u "$OWNER")" "$(id -g "$OWNER")" "${memory:-768m}" "${audio:-auto}" > "$STACK_DIR/.env.new"
  mv -f "$STACK_DIR/.env.new" "$STACK_DIR/.env"
}

# --- 1. Checks --------------------------------------------------------------
echo "== checks =="
mem_mb="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
total_mb="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)"
disk_mb="$(df -Pm /var | awk 'NR==2 {print $4}')"
echo "machine   $(uname -m), $(nproc) CPU"
echo "memory    ${mem_mb} MB free of ${total_mb} MB (needs ${MIN_MEM_MB})"
echo "disk      ${disk_mb} MB free (needs ${MIN_DISK_MB} plus your books)"
if command -v docker >/dev/null 2>&1; then echo "docker    installed"; else echo "docker    will be installed"; fi

problems=0
[ "$mem_mb" -ge "$MIN_MEM_MB" ] || { echo "NOT ENOUGH MEMORY - this could slow HealthLog down" >&2; problems=1; }
[ "$disk_mb" -ge "$MIN_DISK_MB" ] || { echo "NOT ENOUGH DISK" >&2; problems=1; }
if ! ours audiobookshelf && port_open "$PORT"; then
  echo "PORT $PORT is used by something else" >&2
  problems=1
fi
if ! ours audiobooks-watch && port_open "$WATCH_PORT"; then
  echo "PORT $WATCH_PORT is used by something else" >&2
  problems=1
fi

if [ "${1:-}" = "--check" ]; then
  [ "$problems" = 0 ] && echo "looks fine - nothing was changed"
  exit "$problems"
fi
[ -z "${1:-}" ] || die "unknown option: $1"
[ "$problems" = 0 ] || die "fix the above first - nothing was changed"
id -u "$OWNER" >/dev/null 2>&1 || die "user $OWNER does not exist"
command -v caddy >/dev/null 2>&1 || die "caddy is not installed - run deploy/bootstrap.sh first"
public_ip >/dev/null

# --- 2. Docker --------------------------------------------------------------
echo "== docker =="
if ! command -v docker >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  # </dev/null: the account answers may be waiting on stdin.
  apt-get update -y </dev/null
  apt-get install -y docker.io docker-compose-v2 </dev/null
fi
docker compose version >/dev/null 2>&1 || die "Docker is here without Compose - install docker-compose-v2 (or docker-compose-plugin)"
systemctl enable --now docker >/dev/null 2>&1 || true
docker info >/dev/null 2>&1 || die "Docker is not running - check: journalctl -u docker -n 50"

# --- 3. Audiobookshelf ------------------------------------------------------
echo "== audiobookshelf =="
uid="$(id -u "$OWNER")"; gid="$(id -g "$OWNER")"
# The library is owned by ubuntu so scp works; state is private.
install -d -m 0755 -o "$uid" -g "$gid" "$BOOKS_DIR"
install -d -m 0750 -o "$uid" -g "$gid" "$STATE_DIR" "$STATE_DIR/config" "$STATE_DIR/metadata"
install -d -m 0750 -o "$uid" -g "$gid" "$WATCH_DIR"
install -d -m 0755 "$STACK_DIR"
[ "$HERE" = "$STACK_DIR" ] || install -m 0644 "$HERE/docker-compose.yml" "$HERE/watch.mjs" "$STACK_DIR/"
write_env
docker compose --project-directory "$STACK_DIR" up -d
# A changed watch.mjs alone would not restart it.
docker compose --project-directory "$STACK_DIR" up -d --no-deps --force-recreate audiobooks-watch

for _ in $(seq 1 60); do ok "$ABS/healthcheck" && break; sleep 1; done
ok "$ABS/healthcheck" || die "Audiobookshelf did not start - check: docker logs audiobookshelf"
for _ in $(seq 1 20); do ok "$WATCH/health" && break; sleep 1; done
ok "$WATCH/health" || die "the watch add-on did not start - check: docker logs audiobooks-watch"

# --- 4. Account and library, while still private ----------------------------
# JSON goes over stdin, so the password never appears in a process list.
json() { python3 -I -c 'import json,sys; d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d=d.get(k) if isinstance(d,dict) else None
print("" if d is None else d)' "$1"; }

if [ "$(curl -fsS "$ABS/status" | json isInit)" = "True" ]; then
  echo "admin account already exists - leaving it alone"
else
  echo "Create your Audiobookshelf admin account (this site will be on the internet)."
  read -r -p "Username: " abs_user
  [ -n "$abs_user" ] || die "username is empty"
  while :; do
    read -r -s -p "Password (12+ characters): " abs_pass; echo
    [ "${#abs_pass}" -ge 12 ] || { echo "too short"; continue; }
    read -r -s -p "Again: " abs_again; echo
    [ "$abs_pass" = "$abs_again" ] && break
    echo "they do not match"
  done
  creds="$(printf '%s\0%s' "$abs_user" "$abs_pass" | python3 -I -c 'import json,sys
u,p=sys.stdin.buffer.read().decode().split("\0"); print(json.dumps({"username":u,"password":p}))')"
  unset abs_pass abs_again
  printf '{"newRoot":%s}' "$creds" \
    | curl -fsS -o /dev/null -H 'content-type: application/json' --data-binary @- "$ABS/init" \
    || die "could not create the account"
  token="$(printf '%s' "$creds" | curl -fsS -H 'content-type: application/json' --data-binary @- "$ABS/login" | json user.accessToken)"
  unset creds
  [ -n "$token" ] || die "the new account could not sign in"
  printf 'header = "Authorization: Bearer %s"\n' "$token" \
    | curl -fsS -K - -H 'content-type: application/json' \
        -d '{"name":"Audiobooks","mediaType":"book","icon":"audiobookshelf","provider":"audible.uk","folders":[{"fullPath":"/audiobooks"}]}' \
        "$ABS/api/libraries" > "$STACK_DIR/.library" || die "could not create the library"
  # Picks up books left by an earlier install; new ones are noticed by themselves.
  printf 'header = "Authorization: Bearer %s"\n' "$token" \
    | curl -fsS -K - -o /dev/null -X POST "$ABS/api/libraries/$(json id < "$STACK_DIR/.library")/scan" || true
  rm -f "$STACK_DIR/.library"
  unset token
  echo "account and library created"
fi
[ "$(curl -fsS "$ABS/status" | json isInit)" = "True" ] || die "no admin account yet - not publishing the site"

# --- 5. HTTPS ---------------------------------------------------------------
echo "== https =="
add_site books "$PORT"
add_site watch "$WATCH_PORT"

echo
echo "Done. The certificates can take a minute."
echo "  Library, for the browser and phone:       https://books.$(public_ip).sslip.io"
echo "  Watch app, for both 'server' and 'proxy': https://watch.$(public_ip).sslip.io"
echo "Books go in ${BOOKS_DIR}/<Author>/<Title>/ or through Upload on the site."
