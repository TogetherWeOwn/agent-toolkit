#!/usr/bin/env bash
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"

case "${#}:${1:-}" in
  1:check) ;;
  *)
    echo "usage: agent-check.sh check" >&2
    exit 64
    ;;
esac

for cmd in node npm git flock; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "agent-check.sh: missing required command: $cmd" >&2
    exit 127
  fi
done

if [ -n "${XDG_CACHE_HOME:-}" ]; then
  lock_dir="$XDG_CACHE_HOME/agent-check-locks/agent-toolkit"
elif [ -n "${HOME:-}" ]; then
  lock_dir="$HOME/.cache/agent-check-locks/agent-toolkit"
else
  lock_dir="${TMPDIR:-/tmp}/agent-check-locks-agent-toolkit-$(id -u)"
fi
mkdir -p "$lock_dir" || exit 126
[ -d "$lock_dir" ] && [ ! -L "$lock_dir" ] || exit 126
chmod 700 "$lock_dir" || exit 126
if command -v sha256sum >/dev/null 2>&1; then
  lock_key="$(printf '%s\n' "$repo_root" | sha256sum | awk '{print $1}')" || exit 126
else
  lock_key="$(printf '%s\n' "$repo_root" | cksum | awk '{print $1 "-" $2}')" || exit 126
fi
lock_path="$lock_dir/$lock_key.lock"
[ -n "$lock_path" ] && [ ! -L "$lock_path" ] || exit 126
exec 9>>"$lock_path" || exit 126
flock 9 || exit 126

if command -v sha256sum >/dev/null 2>&1; then
  want_hash="$(sha256sum package-lock.json | awk '{print $1}')" || exit 126
else
  want_hash="$(cksum package-lock.json | awk '{print $1 "-" $2}')" || exit 126
fi
stamp_file="node_modules/.agent-check-lock.sha256"
have_hash=""
if [ -f "$stamp_file" ] && [ ! -L "$stamp_file" ]; then
  have_hash="$(cat "$stamp_file" 2>/dev/null || true)"
fi
if [ ! -d node_modules ] || [ ! -x node_modules/.bin/tsc ] || [ "$have_hash" != "$want_hash" ]; then
  npm ci --ignore-scripts --no-audit --no-fund 9>&- || exit 126
  printf '%s\n' "$want_hash" > "$stamp_file.tmp" || exit 126
  mv -f "$stamp_file.tmp" "$stamp_file" || exit 126
fi

run_dir="$repo_root"
tmp_dir=""
cleanup() {
  if [ -n "$tmp_dir" ]; then
    rm -rf -- "$tmp_dir"
    tmp_dir=""
  fi
}
trap cleanup EXIT
trap 'cleanup; trap - TERM; kill -TERM $$' TERM
trap 'cleanup; trap - INT; kill -INT $$' INT

if [ ! -e .git ] && [ ! -L .git ]; then
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/agent-toolkit-agent-check.XXXXXX")" || exit 126
  chmod 700 "$tmp_dir" || exit 126
  tar -cf - --exclude='./node_modules' --exclude='./dist' --exclude='./.git' . | tar -xf - -C "$tmp_dir" || exit 126
  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$tmp_dir" init -q --initial-branch=main 9>&- || exit 126
  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$tmp_dir" add -- . 9>&- || exit 126
  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    GIT_AUTHOR_NAME=agent-check GIT_AUTHOR_EMAIL=agent-check@invalid \
    GIT_COMMITTER_NAME=agent-check GIT_COMMITTER_EMAIL=agent-check@invalid \
    git -C "$tmp_dir" -c commit.gpgsign=false commit -q -m "agent-check snapshot" 9>&- || exit 126
  ln -s "$repo_root/node_modules" "$tmp_dir/node_modules" || exit 126
  run_dir="$tmp_dir"
fi

(cd "$run_dir" && npm run check 9>&-)
