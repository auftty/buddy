#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ ! -d desktop/node_modules/electron ]; then
  echo 'Сначала установите зависимости: npm ci --prefix desktop' >&2
  exit 1
fi
node -e 'const s=require("node:net").createServer(); s.once("error",()=>{console.error("Порт 8080 недоступен. Остановите прежний сервер Buddy.");process.exit(1)}); s.listen(8080,"127.0.0.1",()=>s.close())'
tmp=$(mktemp -d)
server_pid= desktop_pid=
cleanup() {
  for pid in "$desktop_pid" "$server_pid"; do
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi
  done
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
(cd desktop && unset GROQ_API_KEY && npm run build)
(cd server && go build -o "$tmp/buddy" .)
(
  if [ -f .env ]; then set -a; . ./.env; set +a; fi
  exec "$tmp/buddy" -web desktop/out
) &
server_pid=$!
i=0
until curl --noproxy '*' -fsS --max-time 1 http://127.0.0.1:8080/healthz >/dev/null 2>&1; do
  kill -0 "$server_pid" 2>/dev/null || exit 1
  i=$((i + 1)); [ "$i" -lt 50 ] || { echo 'Сервер Buddy не запустился.' >&2; exit 1; }
  sleep 0.1
done
kill -0 "$server_pid" 2>/dev/null || exit 1
unset GROQ_API_KEY
electron=$(node -p 'require("./desktop/node_modules/electron")')
"$electron" "$PWD/desktop" &
desktop_pid=$!
wait "$desktop_pid"
