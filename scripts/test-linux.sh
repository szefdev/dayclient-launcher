#!/usr/bin/env bash
# Otwiera launcher z pliku AppImage i z zainstalowanego pakietu .deb. Uruchamiane w GitHub Actions.
set -euo pipefail
# Nowe Ubuntu domyślnie blokuje piaskownicę Chromium programom bez profilu AppArmor. Serwery GitHuba mają to wyłączone.
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1 || true
command -v xvfb-run >/dev/null || { sudo apt-get update; sudo apt-get install -y xvfb; }
xvfb-run -a node scripts/test-app.js dist/DayClient-Launcher-Linux.AppImage screenshot-appimage.png
sudo apt-get update
sudo apt-get install -y ./dist/*.deb
xvfb-run -a node scripts/test-app.js /usr/bin/dayclient-launcher screenshot-deb.png
