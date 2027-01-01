'use strict';
/**
 * Otwiera zbudowany launcher w pustym folderze, sprawdza, czy okno się wczytało, i robi zrzut ekranu.
 * Użycie: node scripts/test-app.js <plik programu> [zrzut.png]
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 9333;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function openPage(child) {
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`Launcher zamknął się z kodem ${child.exitCode}`);
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch(() => []);
    const page = pages.find((p) => p.url.includes('renderer/index.html'));
    if (page) return new WebSocket(page.webSocketDebuggerUrl);
    await wait(1000);
  }
  throw new Error('Okno launchera się nie otworzyło');
}

(async () => {
  const [program, shot = 'screenshot.png'] = process.argv.slice(2);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dayclient-app-'));
  const child = spawn(program, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(root, 'okno')}`], {
    env: { ...process.env, DAYCLIENT_ROOT: root }, stdio: 'inherit',
  });
  try {
    const socket = await openPage(child);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let id = 0;
    const call = (method, params) => new Promise((resolve) => {
      const own = ++id;
      socket.addEventListener('message', function answer({ data }) {
        const message = JSON.parse(data);
        if (message.id !== own) return;
        socket.removeEventListener('message', answer);
        resolve(message.result);
      });
      socket.send(JSON.stringify({ id: own, method, params }));
    });
    const read = async (expression) => (await call('Runtime.evaluate', { expression })).result.value;
    // Wersja gry pojawia się na ekranie dopiero, gdy proces główny wczyta instancje i ustawienia.
    for (let i = 0; !await read("document.getElementById('instance-name').textContent"); i++) {
      if (i > 20) throw new Error('Launcher nie wczytał danych');
      await wait(1000);
    }
    await wait(2000);
    fs.writeFileSync(shot, Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    console.log(`Launcher działa (${await read('document.body.dataset.platform')}).`);
    socket.close();
  } finally {
    child.kill();
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
