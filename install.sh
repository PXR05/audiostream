#!/bin/sh
# Parse the entire installer before running it, including when read from a pipe.
{
set -eu
umask 077

repo_url=https://raw.githubusercontent.com/PXR05/audiostream/main
model_url=https://essentia.upf.edu/models/feature-extractors/discogs-effnet/discogs-effnet-bsdynamic-1.onnx
target=
yes=false
dry_run=false
radio=false
staged_file=
install_lock=

usage() {
  cat <<'EOF'
Usage: sh install.sh [--dry-run] [--dir PATH] [--yes] [--with-radio]

Set up AudioStream on a Linux server using Docker Compose v2.24.4 or newer.
  --dir PATH        Deployment directory (default: ~/audiostream)
  --dry-run         Preview setup and the generated .env without making changes
  --yes             Use defaults without asking questions
  --with-radio      Download the optional EffNet model if it is missing
  --help            Show this help
EOF
}

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

read_key() {
  key=$(dd bs=1 count=1 <&3 2>/dev/null && printf '.') || fail 'Input interrupted.'
  key=${key%.}
}

take_last_character() {
  rest=$1 character=
  while [ -n "$rest" ]; do
    remaining=${rest%?}
    byte=${rest#"$remaining"}
    character=$byte$character
    rest=$remaining
    case $byte in [$utf8_continuation]) ;; *) break ;; esac
  done
}

take_first_character() {
  rest=${1#?}
  character=${1%"$rest"}
  while [ -n "$rest" ]; do
    remaining=${rest#?}
    byte=${rest%"$remaining"}
    case $byte in
      [$utf8_continuation]) character=$character$byte; rest=$remaining ;;
      *) break ;;
    esac
  done
}

ask() (
  label=$1 default=$2 placeholder=${3:-$2}
  prefix="  $label > "
  if [ "${TERM:-dumb}" = dumb ] || ! tty_state=$(stty -g <&3); then
    printf '%s[%s] ' "$prefix" "$placeholder" >&3
    read -r answer <&3 || fail 'Input interrupted.'
    printf '%s' "${answer:-$default}"
    exit 0
  fi

  trap 'stty "$tty_state" <&3' 0
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  stty -icanon -echo min 1 time 0 <&3 || fail 'Could not configure the terminal.'

  # POSIX sh reads terminal input a byte at a time. Move or erase a full UTF-8 character.
  export LC_ALL=C
  utf8_continuation=$(printf '\200-\277')
  esc=$(printf '\033') backspace=$(printf '\010') erase=$(printf '\177')
  ctrl_a=$(printf '\001') ctrl_d=$(printf '\004') ctrl_e=$(printf '\005') ctrl_u=$(printf '\025')
  cr=$(printf '\r')
  newline='
'
  left= right=
  if [ $((${#prefix} + 9)) -gt "$terminal_columns" ]; then
    prefix="  $(printf '%.*s' "$((terminal_columns - 14))" "$label") > "
  fi
  width=$((terminal_columns - ${#prefix} - 1))
  hint=$placeholder
  if [ -z "$muted" ]; then hint="[$placeholder]"; fi

  while :; do
    printf '\r\033[2K%s' "$prefix" >&3
    if [ -z "$left$right" ]; then
      printf '%s%.*s%s' "$muted" "$width" "$hint" "$reset" >&3
      column=${#prefix}
    else
      shown=$left
      if [ "${#shown}" -ge "$width" ]; then
        shown=$(printf '%s' "$shown" | cut -c "$((${#shown} - width + 2))-")
      fi
      printf '%s%.*s' "$shown" "$((width - ${#shown}))" "$right" >&3
      case $shown in
        *[$utf8_continuation]*) shown_columns=$(printf '%s' "$shown" | tr -d "$utf8_continuation") ;;
        *) shown_columns=$shown ;;
      esac
      column=$((${#prefix} + ${#shown_columns}))
    fi
    printf '\r\033[%dC' "$column" >&3

    read_key
    case $key in
      "$newline"|"$cr") break ;;
      '') fail 'Input interrupted.' ;;
      "$erase"|"$backspace") take_last_character "$left"; left=$rest ;;
      "$ctrl_a") right=$left$right; left= ;;
      "$ctrl_e") left=$left$right; right= ;;
      "$ctrl_u") left=; right= ;;
      "$ctrl_d")
        [ -n "$left$right" ] || fail 'Input interrupted.'
        take_first_character "$right"; right=$rest ;;
      "$esc")
        # A short timeout lets a standalone Escape leave the field unchanged.
        stty min 0 time 1 <&3 || fail 'Could not configure the terminal.'
        read_key
        sequence=
        case $key in
          '['|O)
            while :; do
              read_key
              sequence=$sequence$key
              case $key in ''|[[:alpha:]~]) break ;; esac
            done ;;
        esac
        stty min 1 time 0 <&3 || fail 'Could not configure the terminal.'
        case $sequence in
          D)
            take_last_character "$left"
            right=$character$right
            left=$rest ;;
          C)
            take_first_character "$right"
            left=$left$character
            right=$rest ;;
          H|1~|7~) right=$left$right; left= ;;
          F|4~|8~) left=$left$right; right= ;;
          3~) take_first_character "$right"; right=$rest ;;
        esac ;;
      [[:cntrl:]]) ;;
      *) left=$left$key ;;
    esac
  done

  read -r answer <<EOF
$left$right
EOF
  label=${label% (y/n)}
  label=${label%\?}
  display=${answer:-$placeholder}
  if [ $((${#label} + 9)) -gt "$terminal_columns" ]; then
    label=$(printf '%.*s' "$((terminal_columns - 9))" "$label")
  fi
  width=$((terminal_columns - ${#label} - 5))
  if [ "${#display}" -gt "$width" ]; then
    display=$(printf '%.*s...' "$((width - 3))" "$display")
  fi
  printf '\r\033[2K  %s: %s\n' "$label" "$display" >&3
  printf '%s' "${answer:-$default}"
)

confirm() {
  while :; do
    confirmation=$(ask "$1 (y/n)" n no) || exit 1
    case $confirmation in
      [yY]|[yY][eE][sS]) return 0 ;;
      [nN]|[nN][oO]) return 1 ;;
      *) printf '  ! Enter y or n.\n' >&3 ;;
    esac
  done
}

cleanup() {
  if [ -n "$staged_file" ]; then rm -f -- "$staged_file"; fi
  if [ -n "$install_lock" ]; then rmdir -- "$install_lock"; fi
}

trap cleanup 0
trap 'exit 130' INT
trap 'exit 143' TERM

while [ "$#" -gt 0 ]; do
  case $1 in
    --dir) [ -n "${2:-}" ] || fail '--dir requires a path.'; target=$2; shift ;;
    --yes) yes=true ;;
    --dry-run) dry_run=true ;;
    --with-radio) radio=true ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1. See --help." ;;
  esac
  shift
done

if ! $dry_run; then
  [ "$(uname -s)" = Linux ] || fail 'Run this installer on Linux.'
  command -v docker >/dev/null || fail 'Install Docker Engine and Docker Compose first, then rerun. See https://docs.docker.com/engine/install/.'
  version=$(docker compose version --short 2>/dev/null) || fail 'Install the Docker Compose plugin first. See https://docs.docker.com/compose/install/linux/.'
  printf '%s\n' "$version" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+' ||
    fail "Could not read Docker Compose version: $version."
  version_number=${version#v}
  major=${version_number%%.*}
  minor_patch=${version_number#*.}
  minor=${minor_patch%%.*}
  patch=${minor_patch#*.}
  patch=${patch%%[!0-9]*}
  if [ "$major" -lt 2 ] ||
    { [ "$major" -eq 2 ] && { [ "$minor" -lt 24 ] || { [ "$minor" -eq 24 ] && [ "$patch" -lt 4 ]; }; }; }; then
    fail "Docker Compose v2.24.4 or newer is required (found $version)."
  fi
  endpoint=${DOCKER_HOST:-}
  if [ -n "${DOCKER_CONTEXT:-}" ] || [ -z "$endpoint" ]; then
    endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}') || fail 'Select a local Docker context and rerun.'
  fi
  case $endpoint in
    unix:///*|tcp://localhost:*|tcp://127.0.0.1:*|tcp://\[::1\]:*) ;;
    *) fail 'Select a local Docker context. The containers use files from this server.' ;;
  esac
  docker info >/dev/null 2>&1 || fail 'Start Docker and make sure your account can run docker info, then rerun.'
fi
bold= muted= reset= terminal_columns=80
if ! $yes; then
  if ! ( : <> /dev/tty ) 2>/dev/null; then
    fail 'No interactive terminal. Pass --yes to use the defaults.'
  fi
  exec 3<> /dev/tty
  if [ "${TERM:-dumb}" != dumb ] && [ -z "${NO_COLOR:-}" ]; then
    bold=$(printf '\033[1m')
    muted=$(printf '\033[2m')
    reset=$(printf '\033[0m')
  fi
  if size=$(stty size <&3 2>/dev/null); then
    columns=${size##* }
    case $columns in
      ''|*[!0-9]*) ;;
      *) if [ "$columns" -ge 20 ]; then terminal_columns=$columns; fi ;;
    esac
  fi
fi

download() {
  if command -v curl >/dev/null; then
    curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --retry 3 --connect-timeout 15 --max-time 600 --output "$2" "$1"
  elif command -v wget >/dev/null; then
    wget -O "$2" "$1"
  else
    fail 'Install curl or wget to fetch missing files, then rerun.'
  fi
}

random_hex() (
  bytes=$(od -An -v -tx1 -N "$1" /dev/urandom) || fail 'Could not generate credentials.'
  hex=$(printf '%s' "$bytes" | tr -d '[:space:]') || fail 'Could not generate credentials.'
  [ "${#hex}" -eq $((2 * $1)) ] || fail 'Could not generate credentials.'
  printf '%s' "$hex"
)

choose_settings() {
  port=3000
  username=admin
  bind_address=127.0.0.1
  origin=false
  origin_pattern='https?://([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(:[0-9]{1,5})?'
  if ! $yes; then
    while true; do
      port=$(ask 'API port' 3000)
      if printf '%s\n' "$port" | grep -Eq '^[1-9][0-9]{0,4}$' && [ "$port" -le 65535 ]; then break; fi
      printf '  ! Use a port from 1 to 65535 without leading zeros.\n' >&3
    done
    if confirm 'Listen beyond localhost?'; then
      bind_address=0.0.0.0
    fi
    while true; do
      origin=$(ask 'Browser origins' false 'same origin')
      if [ "$origin" = false ] || printf '%s\n' "$origin" | grep -Eq "^$origin_pattern(,[[:blank:]]*$origin_pattern)*$"; then break; fi
      printf '  ! Use origins like https://player.example.com without a path.\n' >&3
    done
    while true; do
      username=$(ask 'Admin username' admin)
      if printf '%s\n' "$username" | grep -Eq '^[a-zA-Z0-9._-]{3,50}$'; then break; fi
      printf '  ! Use 3–50 letters, digits, dots, underscores, or hyphens.\n' >&3
    done
  fi
  app_image=${AUDIOSTREAM_IMAGE:-ghcr.io/pxr05/audiostream:latest}
  case $app_image in
    ''|*[!a-zA-Z0-9._:/@-]*) fail 'AUDIOSTREAM_IMAGE must be a valid Docker image reference.' ;;
  esac
}

choose_radio() {
  if [ ! -s "$target/models/effnet.onnx" ] && ! $radio && ! $yes; then
    if confirm 'Download the Song Radio model?'; then radio=true; fi
  fi
}

render_env() (
  project_suffix=$1 admin_password=$2 database_password=$3 auto_index=$4
  cat <<EOF
# Deployment and browser access
COMPOSE_PROJECT_NAME=audiostream-$project_suffix
AUDIOSTREAM_IMAGE=$app_image
AUDIOSTREAM_BIND_ADDRESS=$bind_address
PORT=$port
CORS_ORIGIN='$origin'
CORS_CREDENTIALS=true

# Admin account and PostgreSQL
ADMIN_USERNAME=$username
ADMIN_PASSWORD=$admin_password
DATABASE_PASSWORD=$database_password
DATABASE_URL=postgres://root:$database_password@db:5432/cadence

# YouTube downloads and Song Radio
YTDLP_SERVICE_URL=http://ytdlp:8080
RADIO_AUTO_INDEX=$auto_index

# Optional providers and storage
YOUTUBE_API_KEY=
BETTER_LYRICS_API_KEY=
LRC_RED_CONTACT_EMAIL=
TIDAL_PROXY_LIST_URL=
S3_ENDPOINT=
S3_ACCESS_KEY=
S3_SECRET_KEY=
S3_BUCKET=
EOF
)

if ! $yes; then
  title='AudioStream setup'
  if $dry_run; then title="$title · dry run"; fi
  printf '  %s%s%s\n' "$bold" "$title" "$reset" >&3
fi
if [ -z "$target" ]; then
  target=$HOME/audiostream
  if ! $yes; then
    target=$(ask 'Deployment directory' "$target")
  fi
fi
case $target in '~/'*) target=$HOME/${target#\~/} ;; esac

if $dry_run; then
  if [ ! -e "$target/.env" ]; then choose_settings; fi
  choose_radio
  printf '\nDry run · %s\n' "$target"
  if $radio && [ ! -s "$target/models/effnet.onnx" ]; then printf 'Song Radio: download model\n'; fi
  if [ -e "$target/.env" ]; then
    printf 'Configuration: reuse existing .env\n'
  else
    printf '\n.env preview (generated values shown as placeholders)\n\n'
    auto_index=false
    if $radio || [ -s "$target/models/effnet.onnx" ]; then auto_index=true; fi
    render_env '<generated_id>' '<generated_admin_password>' '<generated_database_password>' "$auto_index"
  fi
  exit 0
fi

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
mkdir -p -- "$target"
CDPATH= cd -- "$target"
target=$(pwd -P)
lock_path=$target/.audiostream-install.lock
if ! mkdir -- "$lock_path"; then
  fail "Could not acquire $lock_path. If a previous run was interrupted, remove the empty lock directory only after confirming no installer is running."
fi
install_lock=$lock_path

for path in .env compose.yaml compose.override.yaml ytdlp-server.ts; do
  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then fail "$target/$path must be a regular file."; fi
done
if [ -e compose.override.yaml ] && ! grep -qx '# Created by the AudioStream Linux installer' compose.override.yaml; then
  fail 'This directory already has a Compose override. Use a separate deployment directory.'
fi
if { [ ! -e compose.override.yaml ] && [ -e .env ]; } ||
  { [ -e database ] && { [ ! -e .env ] || [ ! -e compose.override.yaml ]; }; }; then
  fail 'Found existing configuration or database data. Use a separate directory, or restore the original installer files.'
fi
if [ ! -e .env ]; then choose_settings; fi
choose_radio

stage() { staged_file=$(mktemp "${1}.tmp.XXXXXXXX"); }

publish() {
  [ ! -d "$1" ] || fail "$1 must be a file."
  chmod "$2" "$staged_file"
  mv -f -- "$staged_file" "$1"
  staged_file=
}

for file in compose.yaml ytdlp-server.ts; do
  if [ -s "$file" ]; then continue; fi
  stage "$file"
  if [ -s "$source_dir/$file" ]; then
    cp -- "$source_dir/$file" "$staged_file"
  else
    printf 'Downloading %s\n' "$file"
    download "$repo_url/$file" "$staged_file" || fail "Could not download $file. Rerun to retry."
  fi
  [ -s "$staged_file" ] || fail "The downloaded $file is empty."
  publish "$file" 0644
done

mkdir -p -- logs uploads temp models .audiostream-secrets
[ ! -L .audiostream-secrets ] || fail '.audiostream-secrets must be a local directory.'
chmod 0700 .audiostream-secrets
cookies=.audiostream-secrets/cookies.txt
if [ -L "$cookies" ] || { [ -e "$cookies" ] && [ ! -f "$cookies" ]; }; then fail "$cookies must be a regular file."; fi
if [ ! -e "$cookies" ]; then
  stage "$cookies"
  publish "$cookies" 0644
fi

if $radio && [ ! -s models/effnet.onnx ]; then
  stage models/effnet.onnx
  download "$model_url" "$staged_file" || fail 'Model download failed. Rerun to retry or skip Song Radio.'
  publish models/effnet.onnx 0644
fi

if [ ! -e compose.override.yaml ]; then
  stage compose.override.yaml
  cat > "$staged_file" <<'EOF'
# Created by the AudioStream Linux installer
services:
  server:
    depends_on:
      db:
        condition: service_healthy
      ytdlp:
        condition: service_healthy
    ports: !override
      - "${AUDIOSTREAM_BIND_ADDRESS:-127.0.0.1}:${PORT:-3000}:${PORT:-3000}"
    environment:
      ADMIN_USERNAME: ${ADMIN_USERNAME:?Restore ADMIN_USERNAME in .env}
      ADMIN_PASSWORD: ${ADMIN_PASSWORD:?Restore ADMIN_PASSWORD in .env}
      DATABASE_URL: ${DATABASE_URL:?Restore DATABASE_URL in .env}
  db:
    ports: !reset []
    environment:
      POSTGRES_PASSWORD: ${DATABASE_PASSWORD:?Restore DATABASE_PASSWORD in .env}
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "root", "-d", "cadence"]
  ytdlp:
    volumes:
      - type: bind
        source: ./.audiostream-secrets/cookies.txt
        target: /app/cookies.txt
        read_only: true
        bind:
          create_host_path: false
EOF
  publish compose.override.yaml 0644
fi

if [ ! -e .env ]; then
  admin_password=$(random_hex 24)
  database_password=$(random_hex 24)
  project_suffix=$(random_hex 4)
  auto_index=false
  if [ -s models/effnet.onnx ]; then auto_index=true; fi
  stage .env
  render_env "$project_suffix" "$admin_password" "$database_password" "$auto_index" > "$staged_file"
  publish .env 0600
else
  printf 'Reusing %s/.env and its credentials.\n' "$target"
  chmod 0600 .env
fi

# Read deployment credentials and listener settings from the selected deployment.
unset COMPOSE_PROJECT_NAME AUDIOSTREAM_IMAGE AUDIOSTREAM_BIND_ADDRESS PORT CORS_ORIGIN CORS_CREDENTIALS \
  ADMIN_USERNAME ADMIN_PASSWORD DATABASE_PASSWORD DATABASE_URL YTDLP_SERVICE_URL \
  RADIO_AUTO_INDEX RADIO_MODEL RADIO_MODEL_DIR MULTIWORKER MAX_FILE_SIZE_MB MAX_IMAGE_SIZE_MB \
  YOUTUBE_API_KEY YOUTUBE_CLIENT BETTER_LYRICS_API_KEY LRC_RED_CONTACT_EMAIL TIDAL_PROXY_LIST_URL \
  S3_ENDPOINT S3_ACCESS_KEY S3_SECRET_KEY S3_BUCKET
compose() { docker compose --env-file .env -f compose.yaml -f compose.override.yaml "$@"; }
printf 'Starting AudioStream. Docker Compose waits up to 300 seconds for services.\n'
if ! compose up --wait --wait-timeout 300 --pull missing; then
  compose ps --all || true
  printf 'From %s, run docker compose logs --tail=100 db ytdlp server.\n' "$target" >&2
  fail 'The stack did not become healthy. After correcting the error, rerun the installer.'
fi

container_port=$(compose exec -T server printenv PORT) || fail 'Could not determine the API container port.'
binding=$(compose port server "$container_port") || fail 'The API container has no published port.'
health_host=${binding%:*}
case $health_host in
  0.0.0.0) health_host=127.0.0.1 ;;
  '[::]') health_host='[::1]' ;;
esac
health_url=http://$health_host:${binding##*:}/health
printf '\nAudioStream is ready.\n'
printf 'Deployment directory: %s\nLocal health endpoint: %s\n' "$target" "$health_url"
printf 'Initial admin credentials are in %s/.env (ADMIN_USERNAME and ADMIN_PASSWORD).\n' "$target"
printf 'Run docker compose ps from the deployment directory to check status.\n'
}
