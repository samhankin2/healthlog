#!/bin/bash
#
# Audiobookshelf on the HealthLog VPS. Run as root on the box; safe to re-run.
#
#   sudo bash setup.sh --check          report memory, disk and Docker; change nothing
#   sudo bash setup.sh                  install Audiobookshelf
#   sudo bash setup.sh watchshelf       then add the WatchShelf sidecar for the watch
#   sudo bash setup.sh site NAME PORT   publish https://NAME.<ip>.sslip.io -> 127.0.0.1:PORT
#
# What it does:
#   1. checks memory, disk and that port 13378 is free
#   2. installs Docker from Ubuntu's own packages if it is missing
#   3. starts Audiobookshelf on 127.0.0.1 only
#   4. creates your admin account and the library BEFORE the site is public:
#      a fresh Audiobookshelf lets the first visitor claim the admin account
#   5. adds books.<ip>.sslip.io to the live Caddyfile. The other sites in it are
#      kept; the old file is put back if Caddy or HealthLog stops answering
#
# Never touches /opt/healthlog, /var/lib/healthlog or the healthlog service.
#
# Environment: PUBLIC_IP (default: read from the live Caddyfile), ABS_MEMORY
# (default 768m), WATCH_KBPS (default 64). The last two are remembered.
#
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_DIR="/opt/audiobooks"
BOOKS_DIR="/srv/audiobooks"
STATE_DIR="/var/lib/audiobookshelf"
OWNER="ubuntu"
PORT="13378"
WATCH_DIR="/var/lib/watchshelf"
WATCH_PORT="18081"
ABS="http://127.0.0.1:${PORT}"
CADDYFILE="/etc/caddy/Caddyfile"
MIN_DISK_MB=3000
MIN_MEM_MB=400

die() { echo "ERROR: $*" >&2; exit 1; }
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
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
# Append one site, or leave everything exactly as it was.
add_site() {
  local name="$1" port="$2" host backup healthlog_up=0
  [[ "$name" =~ ^[a-z0-9-]+$ ]] || die "site name must be lower-case letters, digits or -"
  [[ "$port" =~ ^[0-9]+$ ]] || die "port must be a number"
  [ -f "$CADDYFILE" ] || die "$CADDYFILE not found - run deploy/bootstrap.sh first"
  host="${name}.$(public_ip).sslip.io"

  if grep -qE "^${host//./\\.}[[:space:]]*\{" "$CADDYFILE"; then
    echo "$host is already in the Caddyfile - leaving it alone"
    return 0
  fi

  healthlog_public && healthlog_up=1
  backup="${CADDYFILE}.before-${name}.$(date -u +%Y%m%d%H%M%S)"
  cp -p "$CADDYFILE" "$backup"

  # >> keeps the file's owner and mode.
  cat >> "$CADDYFILE" <<SITE

# Added by healthlog deploy/audiobooks/setup.sh
${host} {
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		-Server
	}
	# No access log on purpose: WatchShelf puts sign-in tokens in its URLs.
	reverse_proxy 127.0.0.1:${port}
}
SITE

  if ! caddy validate --adapter caddyfile --config "$CADDYFILE" >/dev/null 2>&1; then
    cp -p "$backup" "$CADDYFILE"
    die "Caddy rejected the new config - restored the old one, nothing restarted"
  fi

  # restart, not reload: the admin API is off (see deploy/Caddyfile).
  systemctl restart caddy || true
  sleep 2
  if [ "$healthlog_up" = 1 ]; then
    for _ in 1 2 3 4 5 6 7 8; do healthlog_public && break; sleep 1; done
  fi
  if ! systemctl is-active --quiet caddy || { [ "$healthlog_up" = 1 ] && ! healthlog_public; }; then
    cp -p "$backup" "$CADDYFILE"
    systemctl restart caddy || true
    die "Caddy or HealthLog stopped answering - restored the old config from $backup"
  fi
  echo "published https://${host} (old config kept at $backup)"
}

if [ "${1:-}" = "site" ]; then
  [ "$#" -eq 3 ] || die "usage: setup.sh site NAME PORT"
  add_site "$2" "$3"
  exit 0
fi

# --- WatchShelf sidecar -----------------------------------------------------
env_get() { sed -n "s/^$1=//p" "$STACK_DIR/.env" 2>/dev/null | head -n 1; }
# Keeps earlier choices (and an installed sidecar) when the script is re-run.
write_env() {
  local memory kbps profiles
  memory="${ABS_MEMORY:-$(env_get ABS_MEMORY)}"
  kbps="${WATCH_KBPS:-$(env_get WATCH_KBPS)}"
  profiles="${1:-$(env_get COMPOSE_PROFILES)}"
  [[ "${kbps:-64}" =~ ^[0-9]+$ ]] || die "WATCH_KBPS must be a number"
  printf 'ABS_UID=%s\nABS_GID=%s\nABS_MEMORY=%s\nWATCH_KBPS=%s\nCOMPOSE_PROFILES=%s\n' \
    "$(id -u "$OWNER")" "$(id -g "$OWNER")" "${memory:-768m}" "${kbps:-64}" "$profiles" > "$STACK_DIR/.env.new"
  mv -f "$STACK_DIR/.env.new" "$STACK_DIR/.env"
}
copy_stack() {
  [ "$HERE" = "$STACK_DIR" ] || install -m 0644 "$HERE/docker-compose.yml" "$STACK_DIR/docker-compose.yml"
}

if [ "${1:-}" = "watchshelf" ]; then
  [ -f "$STACK_DIR/.env" ] && ok "$ABS/healthcheck" || die "install Audiobookshelf first: sudo bash $0"
  ok "http://127.0.0.1:${WATCH_PORT}/health" || ! port_open "$WATCH_PORT" || die "port $WATCH_PORT is used by something else"
  install -d -m 0700 -o "$OWNER" -g "$(id -g "$OWNER")" "$WATCH_DIR"
  copy_stack
  write_env watchshelf
  docker compose --project-directory "$STACK_DIR" up -d
  for _ in $(seq 1 30); do ok "http://127.0.0.1:${WATCH_PORT}/health" && break; sleep 1; done
  ok "http://127.0.0.1:${WATCH_PORT}/health" || die "WatchShelf did not start - check: docker logs watchshelf"
  add_site watchshelf "$WATCH_PORT"
  echo
  echo "Done. In the watch app's settings on your phone, WatchShelf URL is:"
  echo "  https://watchshelf.$(public_ip).sslip.io"
  exit 0
fi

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
if ! ok "$ABS/healthcheck" && port_open "$PORT"; then
  echo "PORT $PORT is used by something else" >&2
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
  apt-get update -y
  apt-get install -y docker.io docker-compose-v2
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
install -d -m 0755 "$STACK_DIR"
copy_stack
write_env
docker compose --project-directory "$STACK_DIR" up -d

for _ in $(seq 1 60); do ok "$ABS/healthcheck" && break; sleep 1; done
ok "$ABS/healthcheck" || die "Audiobookshelf did not start - check: docker logs audiobookshelf"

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
    | curl -fsS -K - -o /dev/null -H 'content-type: application/json' \
        -d '{"name":"Audiobooks","mediaType":"book","icon":"audiobookshelf","provider":"audible.uk","folders":[{"fullPath":"/audiobooks"}]}' \
        "$ABS/api/libraries" || die "could not create the library"
  unset token
  echo "account and library created"
fi
[ "$(curl -fsS "$ABS/status" | json isInit)" = "True" ] || die "no admin account yet - not publishing the site"

# --- 5. HTTPS ---------------------------------------------------------------
echo "== https =="
add_site books "$PORT"

echo
echo "Done: https://books.$(public_ip).sslip.io (the certificate can take a minute)"
echo "Books go in ${BOOKS_DIR}/<Author>/<Title>/ or through Upload on the site."
