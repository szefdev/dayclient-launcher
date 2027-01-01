#!/usr/bin/env bash
# Prawdziwa aktualizacja pliku AppImage: bieżąca wersja ma sama podmienić się na nowszą z lokalnego serwera.
set -euo pipefail
work=$(mktemp -d)
new=99.0.0
npx electron-builder --linux AppImage --x64 --publish never -c.publish.url=http://127.0.0.1:8123 -c.directories.output="$work/old"
npx electron-builder --linux AppImage --x64 --publish never -c.extraMetadata.version=$new -c.directories.output="$work/new"
app="$work/DayClient.AppImage"
cp "$work/old/DayClient-Launcher-Linux.AppImage" "$app"
python3 -m http.server 8123 --bind 127.0.0.1 --directory "$work/new" 2>"$work/server.log" &
server=$!
trap 'kill $server 2>/dev/null; pkill -f "$app" 2>/dev/null || true' EXIT
DAYCLIENT_ROOT="$work/root" "$app" --user-data-dir="$work/window" &
for _ in $(seq 60); do
  if cmp -s "$app" "$work/new/DayClient-Launcher-Linux.AppImage"; then
    sleep 5
    pgrep -f DayClient.AppImage >/dev/null || { echo 'Nowa wersja się nie uruchomiła'; exit 1; }
    echo 'Launcher zaktualizował się sam'
    exit 0
  fi
  sleep 1
done
echo 'Launcher nie zaktualizował się sam'
cat "$work/server.log" "$work/root/launcher-logs/update.log" || true
exit 1
