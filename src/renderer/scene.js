'use strict';
/**
 * Tło launchera: blokowy krajobraz nad wodą, rysowany w małej rozdzielczości i powiększany.
 * Pora dnia idzie za zegarem gracza, a odbicie słońca układa się w paski jak w logo.
 */
const Scene = (() => {
  const PX = 4; // jeden piksel obrazu = 4 piksele okna
  const FRAME_MS = 100;
  const THEMES = {
    dawn: { sky: ['#2b2d5b', '#5a4a80', '#a8648c', '#e88f86', '#ffc49a'], sun: '#fff0cf', sunY: 0.52, far: '#6f4f80', mid: '#493a68', near: '#241f42', cloud: '#ffc9bd', water: ['#a06a8c', '#3a3364'], stars: 0.25 },
    day: { sky: ['#1f64b4', '#2f7fcb', '#4f9bdc', '#7db9e8', '#b4dcf2'], sun: '#fff7cc', sunY: 0.27, far: '#6d9fc4', mid: '#3f7f74', near: '#1f5148', cloud: '#f7fcff', water: ['#4b98cf', '#174f86'], stars: 0 },
    dusk: { sky: ['#1a1b3a', '#3d2a56', '#7d3a62', '#cf5f55', '#ff9d57'], sun: '#ffe2a0', sunY: 0.5, far: '#6b3358', mid: '#3e2447', near: '#1b152e', cloud: '#e8796a', water: ['#a84c56', '#261c3e'], stars: 0.35 },
    night: { sky: ['#070a1c', '#0b1130', '#121b45', '#1b2a5c', '#294074'], sun: '#eaf1ff', sunY: 0.27, far: '#1c2b57', mid: '#121d40', near: '#080d22', cloud: '#2f4377', water: ['#1d3264', '#070b1d'], stars: 1 },
  };

  const canvas = document.getElementById('scene');
  const ctx = canvas.getContext('2d');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  let base = null; // niebo i ląd, rysowane tylko po zmianie rozmiaru lub pory dnia
  let w = 0;
  let h = 0;
  let horizon = 0;
  let theme = THEMES.dusk;
  let paused = false;
  let last = 0;
  let clouds = [];

  /** Powtarzalna losowość, żeby krajobraz był zawsze ten sam. */
  const noise = (n) => {
    const x = Math.sin(n * 127.1) * 43758.5453;
    return x - Math.floor(x);
  };
  const smooth = (x, seed) => {
    const i = Math.floor(x);
    const f = x - i;
    const t = f * f * (3 - 2 * f);
    return noise(i + seed) * (1 - t) + noise(i + 1 + seed) * t;
  };

  function timeOfDay(hour = new Date().getHours()) {
    if (hour >= 5 && hour < 8) return 'dawn';
    if (hour >= 8 && hour < 16) return 'day';
    if (hour >= 16 && hour < 20) return 'dusk';
    return 'night';
  }

  const sunX = () => Math.round(w * 0.7);
  const sunSize = () => Math.max(20, Math.round(h * 0.15 / 2) * 2);

  function paintSky(g) {
    const bands = theme.sky.length;
    const bandH = horizon / bands;
    for (let y = 0; y < horizon; y++) {
      const pos = y / bandH;
      const i = Math.min(bands - 1, Math.floor(pos));
      g.fillStyle = theme.sky[i];
      g.fillRect(0, y, w, 1);
      // Rozproszone przejście między pasami zamiast gładkiego gradientu.
      const f = pos - i;
      if (i < bands - 1 && f > 0.5) {
        g.fillStyle = theme.sky[i + 1];
        const step = f > 0.85 ? 2 : f > 0.68 ? 4 : 8;
        for (let x = (y % 2) * (step / 2); x < w; x += step) g.fillRect(x, y, 1, 1);
      }
    }
  }

  function paintSun(g) {
    const size = sunSize();
    const x = sunX() - size / 2;
    const y = Math.round(horizon * theme.sunY) - size / 2;
    g.fillStyle = theme.sun;
    for (const [grow, alpha] of [[size * 0.6, 0.06], [size * 0.36, 0.09], [size * 0.16, 0.16]]) {
      const d = Math.round(grow);
      g.globalAlpha = alpha;
      g.fillRect(x - d, y - d, size + 2 * d, size + 2 * d);
    }
    g.globalAlpha = 1;
    g.fillRect(x, y, size, size);
    if (theme === THEMES.night) {
      g.fillStyle = '#c4d2f0';
      for (const [cx, cy, s] of [[0.2, 0.2, 0.2], [0.6, 0.5, 0.25], [0.25, 0.65, 0.15]]) {
        g.fillRect(x + Math.round(size * cx), y + Math.round(size * cy), Math.round(size * s), Math.round(size * s));
      }
    }
  }

  /** Pasmo wzgórz z bloków o boku `block`. */
  function paintHills(g, { color, block, height, scale, seed, trees, dip }) {
    g.fillStyle = color;
    for (let x = 0; x < w; x += block) {
      const u = x / w;
      const valley = dip ? 1 - dip * Math.exp(-(((u - 0.68) / 0.2) ** 2)) : 1;
      const n = smooth(x / scale, seed) * 0.7 + smooth(x / (scale / 3), seed + 50) * 0.3;
      const top = horizon - Math.round((n * height * h * valley) / block) * block;
      g.fillRect(x, top, block, horizon - top);
      if (trees && horizon - top > block && noise(x + seed) > 0.8) {
        g.fillRect(x, top - block * 2, block, block * 2);
        g.fillRect(x - block, top - block * 4, block * 3, block * 2);
        g.fillRect(x, top - block * 5, block, block);
      }
    }
  }

  function paintBase() {
    base = document.createElement('canvas');
    base.width = w;
    base.height = h;
    const g = base.getContext('2d');
    paintSky(g);
    paintSun(g);
    paintHills(g, { color: theme.far, block: 4, height: 0.34, scale: 70, seed: 3, dip: 0.75 });
    paintHills(g, { color: theme.mid, block: 4, height: 0.22, scale: 46, seed: 21, trees: true, dip: 0.95 });
    paintHills(g, { color: theme.near, block: 4, height: 0.13, scale: 34, seed: 77, trees: true, dip: 1 });
    for (let y = horizon; y < h; y++) {
      const f = (y - horizon) / (h - horizon);
      g.fillStyle = theme.water[0];
      g.fillRect(0, y, w, 1);
      g.globalAlpha = Math.min(1, Math.floor(f * 8) / 6);
      g.fillStyle = theme.water[1];
      g.fillRect(0, y, w, 1);
      g.globalAlpha = 1;
    }
  }

  function paintStars(t) {
    if (!theme.stars) return;
    ctx.fillStyle = '#ffffff';
    const count = Math.round((w * h) / 260);
    for (let i = 0; i < count; i++) {
      const y = Math.floor(noise(i + 500) * horizon * 0.75);
      const twinkle = 0.45 + 0.4 * Math.sin(t / 900 + i * 2.4);
      ctx.globalAlpha = theme.stars * twinkle * (1 - y / horizon);
      ctx.fillRect(Math.floor(noise(i) * w), y, 1, 1);
    }
    ctx.globalAlpha = 1;
  }

  function paintClouds(t) {
    ctx.fillStyle = theme.cloud;
    ctx.globalAlpha = 0.55;
    for (const c of clouds) {
      const span = w + c.width * 2;
      const x = Math.floor((c.x + (t / 1000) * c.speed) % span) - c.width;
      ctx.fillRect(x, c.y, c.width, 4);
      ctx.fillRect(x + 8, c.y - 4, c.width - 24, 4);
      ctx.fillRect(x + 12, c.y + 4, c.width - 20, 4);
    }
    ctx.globalAlpha = 1;
  }

  function paintWater(t) {
    const depth = h - horizon;
    // Odbicie słońca: poziome paski, coraz węższe i rzadsze, jak w logo.
    ctx.fillStyle = theme.sun;
    const size = sunSize();
    for (let row = 0, y = horizon + 3; y < h - 2; row++, y += 5) {
      const f = (y - horizon) / depth;
      const width = Math.round(size * (1.5 - f) * (0.65 + 0.35 * noise(row + 9)));
      const drift = Math.round(Math.sin(t / 1100 + row * 1.7) * 3 + (noise(row) - 0.5) * size * 0.5);
      ctx.globalAlpha = 0.75 * (1 - f * 0.75);
      ctx.fillRect(sunX() - Math.round(width / 2) + drift, y, width, 2);
    }
    // Drobne fale na całej szerokości.
    ctx.fillStyle = theme.sky[theme.sky.length - 1];
    for (let i = 0; i < w / 5; i++) {
      const y = horizon + 2 + Math.floor(noise(i + 300) * (depth - 3));
      const phase = Math.sin(t / 1300 + i * 1.9);
      if (phase < 0.1) continue;
      ctx.globalAlpha = 0.22 * phase;
      ctx.fillRect(Math.floor(noise(i + 900) * w + phase * 2), y, 3 + Math.floor(noise(i) * 9), 1);
    }
    ctx.globalAlpha = 1;
  }

  function draw(t) {
    if (!base) return;
    ctx.drawImage(base, 0, 0);
    paintStars(t);
    paintClouds(t);
    paintWater(t);
  }

  function resize() {
    w = canvas.width = Math.ceil(innerWidth / PX);
    h = canvas.height = Math.ceil(innerHeight / PX);
    horizon = Math.round(h * 0.68);
    clouds = Array.from({ length: 7 }, (_, i) => ({
      x: noise(i + 40) * w * 1.4, y: Math.round((horizon * (0.1 + noise(i + 60) * 0.4)) / 4) * 4,
      width: 32 + Math.floor(noise(i + 80) * 10) * 4, speed: 0.8 + noise(i) * 1.2,
    }));
    paintBase();
    draw(last);
  }

  function frame(t) {
    requestAnimationFrame(frame);
    if (paused || still.matches || t - last < FRAME_MS) return;
    last = t;
    draw(t);
  }

  let choice = 'auto';
  function setTheme(name = choice) {
    choice = name;
    const time = name === 'auto' ? timeOfDay() : name;
    document.body.dataset.time = time;
    if (theme !== THEMES[time] || !base) {
      theme = THEMES[time];
      resize();
    }
  }

  addEventListener('resize', resize);
  setInterval(() => setTheme(), 60_000);
  setTheme();
  requestAnimationFrame(frame);

  return { setTheme, pause: (value) => { paused = value; } };
})();
