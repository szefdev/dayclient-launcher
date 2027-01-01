#!/usr/bin/env bash
# Instaluje launcher z obrazu .dmg tak jak gracz i sprawdza, czy się otwiera. Uruchamiane w GitHub Actions.
set -euo pipefail
volume=$(hdiutil attach dist/*.dmg -nobrowse | sed -n 's/.*\(\/Volumes\/.*\)/\1/p' | head -1)
app="$RUNNER_TEMP/DayClient Launcher.app"
cp -R "$volume/DayClient Launcher.app" "$app"
hdiutil detach "$volume" -quiet
codesign --verify --deep --strict --verbose=2 "$app"
lipo -archs "$app/Contents/MacOS/DayClient Launcher"
node scripts/test-app.js "$app/Contents/MacOS/DayClient Launcher"
