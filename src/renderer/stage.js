'use strict';
// Głowa na czas wczytywania skina i dla graczy bez niego.
const DEFAULT_HEAD = ['aaaaaaaa', 'aaaaaaaa', 'abbbbbba', 'bbbbbbbb', 'bwebbewb', 'bbbccbbb', 'bbddddbb', 'bbbbbbbb'];
const HEAD_COLORS = { a: '#3d2817', b: '#c68e6f', c: '#a86f52', d: '#7c4634', e: '#3f5fa8', w: '#ffffff' };

/**
 * Lobby: trójwymiarowe postacie graczy na blokowej wyspie, rysowane w WebGL.
 * Jednostką jest jeden piksel skina, postać ma 32 jednostki wysokości i patrzy w stronę +z.
 */
const Stage = (() => {
  const FRAME_MS = 33;
  const DEG = Math.PI / 180;
  const EYE = { y: 28, z: 96, look: 11, fov: 34 };
  /** Miejsca na wyspie: gracz z przodu, znajomi trochę za nim. */
  const SPOTS = [{ x: 0, z: 4, turn: -14 }, { x: -23, z: -10, turn: 16 }, { x: 23, z: -10, turn: -16 }];
  const LIGHT = { dawn: [1, 0.9, 0.86], day: [1.06, 1.05, 1.02], dusk: [1, 0.84, 0.76], night: [0.62, 0.7, 0.95] };

  // Część ciała: rozmiar, punkt obrotu, środek względem tego punktu, miejsce na skinie i jego nakładki.
  const PARTS = {
    head: { size: [8, 8, 8], joint: [0, 24, 0], center: [0, 4, 0], uv: [0, 0], over: [32, 0], grow: 0.5 },
    body: { size: [8, 12, 4], joint: [0, 12, 0], center: [0, 6, 0], uv: [16, 16], over: [16, 32], grow: 0.25 },
    armR: { size: [4, 12, 4], joint: [-5, 22, 0], center: [-1, -4, 0], uv: [40, 16], over: [40, 32], grow: 0.25 },
    armL: { size: [4, 12, 4], joint: [5, 22, 0], center: [1, -4, 0], uv: [32, 48], over: [48, 48], grow: 0.25 },
    legR: { size: [4, 12, 4], joint: [-2, 12, 0], center: [0, -6, 0], uv: [0, 16], over: [0, 32], grow: 0.25 },
    legL: { size: [4, 12, 4], joint: [2, 12, 0], center: [0, -6, 0], uv: [16, 48], over: [0, 48], grow: 0.25 },
  };

  /** Kąty stawów [x, y, z] w stopniach. s to powolny oddech od -1 do 1, t to czas w sekundach. */
  const POSES = {
    stand: (t, s) => ({ head: [s, 6 * Math.sin(t * 0.5), 0], armR: [3 * s, 0, -4 - s], armL: [-3 * s, 0, 4 + s] }),
    wave: (t, s) => ({ head: [-3, 5, 5], armR: [0, 0, -152 + 16 * Math.sin(t * 6)], armL: [-2 * s, 0, 4 + s] }),
    hero: (t, s) => ({ head: [-5 + s, 0, 0], armR: [22, 0, -38 - s], armL: [22, 0, 38 + s], legR: [0, 0, -7], legL: [0, 0, 7] }),
    arms: (t, s) => ({ head: [2 + s, -6, 0], armR: [-58 + s, 34, 0], armL: [-50 + s, -34, 0], legR: [0, 0, -3], legL: [0, 0, 3] }),
    sit: (t, s) => ({ y: -10, head: [s, 8 * Math.sin(t * 0.4), 0], armR: [-32, 0, -6], armL: [-32, 0, 6], legR: [-84, 12, 0], legL: [-84 + 5 * Math.sin(t * 2), -12, 0] }),
  };

  const canvas = document.getElementById('stage');
  const gl = canvas.getContext('webgl', { alpha: true, antialias: true });
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const images = new Map(); // adres skina → gotowa tekstura
  let people = []; // [{ id, skin, pose }], pierwszy to gracz
  let spin = 0;
  let paused = false;
  let dirty = true;
  let last = 0;
  let onLayout = () => {};
  if (!gl) return { setPeople() {}, onLayout() {}, pause() {} };

  // --- Macierze 4x4, kolumnami ---
  const multiply = (a, b) => {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return out;
  };
  const move = (x, y, z) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
  const rotate = (x, y, z) => {
    const [cx, sx, cy, sy, cz, sz] = [x, y, z].flatMap((a) => [Math.cos(a * DEG), Math.sin(a * DEG)]);
    const rx = new Float32Array([1, 0, 0, 0, 0, cx, sx, 0, 0, -sx, cx, 0, 0, 0, 0, 1]);
    const ry = new Float32Array([cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, 0, 0, 0, 1]);
    const rz = new Float32Array([cz, sz, 0, 0, -sz, cz, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    return multiply(ry, multiply(rx, rz));
  };
  function camera(aspect) {
    // Wąskie okno odsuwa kamerę, żeby znajomi po bokach się zmieścili.
    const distance = EYE.z * Math.max(1, 1.2 / aspect);
    const f = 1 / Math.tan((EYE.fov * DEG) / 2);
    const [near, far] = [10, 400];
    const lens = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
    const tilt = Math.atan2(EYE.y - EYE.look, EYE.z) / DEG;
    return multiply(lens, multiply(rotate(tilt, 0, 0), move(0, -EYE.look - (EYE.y - EYE.look) * (distance / EYE.z), -distance)));
  }

  // --- Bryły ---
  /** Prostopadłościan z teksturą rozłożoną tak jak na skinie Minecrafta. */
  function box([w, h, d], [cx, cy, cz], [u, v], grow, [tw, th]) {
    const [x, y, z] = [w / 2 + grow, h / 2 + grow, d / 2 + grow];
    const at = (px, py, pz) => [cx + px * x, cy + py * y, cz + pz * z];
    const faces = [
      [[0, 0, 1], [u + d, v + d, w, h], at(-1, 1, 1), at(1, 1, 1), at(1, -1, 1), at(-1, -1, 1)],
      [[0, 0, -1], [u + 2 * d + w, v + d, w, h], at(1, 1, -1), at(-1, 1, -1), at(-1, -1, -1), at(1, -1, -1)],
      [[-1, 0, 0], [u, v + d, d, h], at(-1, 1, -1), at(-1, 1, 1), at(-1, -1, 1), at(-1, -1, -1)],
      [[1, 0, 0], [u + d + w, v + d, d, h], at(1, 1, 1), at(1, 1, -1), at(1, -1, -1), at(1, -1, 1)],
      [[0, 1, 0], [u + d, v, w, d], at(-1, 1, -1), at(1, 1, -1), at(1, 1, 1), at(-1, 1, 1)],
      [[0, -1, 0], [u + d + w, v, w, d], at(-1, -1, -1), at(1, -1, -1), at(1, -1, 1), at(-1, -1, 1)],
    ];
    return faces.flatMap(([normal, [fu, fv, fw, fh], ...corners]) => {
      const uv = [[fu, fv], [fu + fw, fv], [fu + fw, fv + fh], [fu, fv + fh]];
      return [0, 1, 2, 0, 2, 3].flatMap((i) => [...corners[i], ...normal, uv[i][0] / tw, uv[i][1] / th]);
    });
  }

  function mesh(data) {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    return { buffer, count: data.length / 8 };
  }

  function bodyMeshes(slim) {
    return Object.fromEntries(Object.entries(PARTS).map(([name, part]) => {
      const size = [...part.size];
      const center = [...part.center];
      if (slim && name.startsWith('arm')) {
        size[0] = 3;
        center[0] /= 2;
      }
      return [name, [mesh(box(size, center, part.uv, 0, [64, 64])), mesh(box(size, center, part.over, part.grow, [64, 64]))]];
    }));
  }

  // --- Tekstury ---
  function texture(source) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
    return tex;
  }
  const sheet = (width, height) => {
    const c = Object.assign(document.createElement('canvas'), { width, height });
    return [c, c.getContext('2d', { willReadFrequently: true })];
  };

  /** Postać na czas wczytywania skina i dla graczy bez niego. */
  function defaultSkin() {
    const [c, g] = sheet(64, 64);
    const fill = (color, ...rects) => { g.fillStyle = color; for (const r of rects) g.fillRect(...r); };
    fill('#c68e6f', [0, 8, 32, 8], [16, 0, 8, 8], [40, 16, 16, 16], [32, 48, 16, 16]);
    fill('#3d2817', [8, 0, 8, 8], [0, 8, 8, 4], [16, 8, 8, 4], [24, 8, 8, 8]);
    DEFAULT_HEAD.forEach((row, y) => [...row].forEach((color, x) => fill(HEAD_COLORS[color], [8 + x, 8 + y, 1, 1])));
    fill('#e8804a', [16, 16, 24, 16], [40, 16, 16, 9], [32, 48, 16, 9]);
    fill('#c9653a', [20, 30, 8, 2], [32, 30, 8, 2], [23, 20, 2, 10]);
    fill('#2f3b63', [0, 16, 16, 16], [16, 48, 16, 16]);
    fill('#1c2340', [0, 29, 16, 3], [16, 61, 16, 3]);
    return c;
  }

  /** Stare skiny 64x32 mają jedną rękę i nogę, więc druga strona jest kopią. */
  function fullSkin(image) {
    const [c, g] = sheet(64, 64);
    g.drawImage(image, 0, 0);
    if (image.height < 64) {
      g.drawImage(c, 0, 16, 16, 16, 16, 48, 16, 16);
      g.drawImage(c, 40, 16, 16, 16, 32, 48, 16, 16);
    }
    // Podstawowa warstwa skina jest zawsze nieprzezroczysta, więc pusty piksel oznacza wąskie ręce.
    const slim = image.height === 64 && g.getImageData(54, 20, 1, 1).data[3] === 0;
    return { tex: texture(c), slim };
  }

  function skinFor(url) {
    if (url && !images.has(url)) {
      images.set(url, null);
      launcher.skin(url).then((data) => {
        if (!data) return;
        const image = new Image();
        image.onload = () => {
          if (image.width === 64) images.set(url, fullSkin(image));
          dirty = true;
        };
        image.src = data;
      }).catch(() => setTimeout(() => images.delete(url), 60_000));
    }
    return images.get(url) || fallback;
  }

  /** Trawa z góry i z boku oraz sama ziemia dla spodniej warstwy, po 16 pikseli. */
  function groundTexture() {
    const [c, g] = sheet(64, 64);
    const random = (n) => { const x = Math.sin(n * 91.7) * 43758.5; return x - Math.floor(x); };
    const speckle = (x0, y0, w, h, colors) => {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        g.fillStyle = colors[Math.floor(random((x0 + x) * 131 + (y0 + y) * 17) * colors.length)];
        g.fillRect(x0 + x, y0 + y, 1, 1);
      }
    };
    speckle(0, 32, 64, 32, ['#6d4b30', '#604229', '#75523a', '#69482f']);
    speckle(0, 16, 64, 16, ['#7a5638', '#6d4b30', '#855f3f', '#76533a']);
    speckle(16, 0, 16, 16, ['#6fae4c', '#64a043', '#7ab957', '#69a748']);
    speckle(32, 0, 16, 16, ['#6d4b30', '#5f4029']);
    for (let x = 0; x < 64; x++) {
      g.fillStyle = random(x + 5) > 0.5 ? '#6fae4c' : '#64a043';
      g.fillRect(x, 16, 1, 3 + Math.floor(random(x) * 3));
    }
    return c;
  }

  function islandMesh() {
    const data = [];
    // Każdy wiersz to pas bloków: od, do, wysokość i odległość środka od kamery.
    for (const [from, to, y, z] of [[-1.5, 1.5, -8, -8], [-0.5, 0.5, -8, -24], [-0.5, 0.5, -8, 8], [-0.5, 0.5, -24, -8]]) {
      const under = y < -8 ? 32 : 0; // spodnia warstwa jest z samej ziemi
      for (let x = from; x <= to; x++) data.push(...box([16, 16, 16], [x * 16, y, z], [0, under], 0, [64, 64]));
    }
    return mesh(data);
  }

  function shadowTexture() {
    const [c, g] = sheet(64, 64);
    const fade = g.createRadialGradient(32, 32, 6, 32, 32, 32);
    fade.addColorStop(0, '#000000a0');
    fade.addColorStop(1, '#00000000');
    g.fillStyle = fade;
    g.fillRect(0, 0, 64, 64);
    return c;
  }

  // --- Rysowanie ---
  function compile(vertex, fragment) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    return program;
  }

  let program, uniforms, wide, narrow, island, shadow, fallback, ground, shade;
  function setup() {
    program = compile(`
      attribute vec3 position; attribute vec3 normal; attribute vec2 uv;
      uniform mat4 view; uniform mat4 model;
      varying vec2 at; varying float bright;
      void main() {
        vec3 n = normalize(mat3(model) * normal);
        bright = 0.62 + 0.38 * max(0.0, dot(n, normalize(vec3(0.45, 0.75, 0.7))));
        at = uv;
        gl_Position = view * model * vec4(position, 1.0);
      }`, `
      precision mediump float;
      uniform sampler2D image; uniform vec3 light; uniform float cut;
      varying vec2 at; varying float bright;
      void main() {
        vec4 color = texture2D(image, at);
        if (color.a < cut) discard;
        gl_FragColor = vec4(color.rgb * bright * light * color.a, color.a);
      }`);
    gl.useProgram(program);
    uniforms = Object.fromEntries(['view', 'model', 'light', 'cut'].map((name) => [name, gl.getUniformLocation(program, name)]));
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    wide = bodyMeshes(false);
    narrow = bodyMeshes(true);
    island = islandMesh();
    shadow = mesh(box([20, 0, 16], [0, 0.1, 0], [0, 0], 0, [1, 1]).slice(4 * 48, 5 * 48).map((v, i) => (i % 8 < 6 ? v : [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]][Math.floor(i / 8)][i % 8 - 6])));
    fallback = { tex: texture(defaultSkin()), slim: false };
    ground = texture(groundTexture());
    shade = texture(shadowTexture());
    images.clear();
    dirty = true;
  }

  function drawMesh({ buffer, count }, model) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    [['position', 3, 0], ['normal', 3, 12], ['uv', 2, 24]].forEach(([name, size, offset]) => {
      const place = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(place);
      gl.vertexAttribPointer(place, size, gl.FLOAT, false, 32, offset);
    });
    gl.uniformMatrix4fv(uniforms.model, false, model);
    gl.drawArrays(gl.TRIANGLES, 0, count);
  }

  function drawPerson(person, spot, t, turn) {
    const { tex, slim } = skinFor(person.skin);
    const angles = (POSES[person.pose] || POSES.stand)(t, Math.sin(t * 1.6));
    const base = multiply(move(spot.x, angles.y || 0, spot.z), rotate(0, turn, 0));
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const placed = Object.entries(slim ? narrow : wide).map(([name, meshes]) => {
      const model = multiply(base, multiply(move(...PARTS[name].joint), rotate(...(angles[name] || [0, 0, 0]))));
      return [meshes, model];
    });
    // Nakładki po całym ciele, żeby ich przezroczystość pokazywała to, co pod nimi.
    for (const layer of [0, 1]) for (const [meshes, model] of placed) drawMesh(meshes[layer], model);
  }

  function draw(now) {
    const scale = Math.min(2, devicePixelRatio);
    const [w, h] = [Math.round(canvas.clientWidth * scale), Math.round(canvas.clientHeight * scale)];
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    const t = still.matches ? 0 : now / 1000;
    const view = camera(w / h);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(uniforms.view, false, view);
    gl.uniform3fv(uniforms.light, LIGHT[document.body.dataset.time] || LIGHT.day);
    gl.uniform1f(uniforms.cut, 0.1);
    gl.bindTexture(gl.TEXTURE_2D, ground);
    drawMesh(island, move(0, 0, 0));
    gl.uniform1f(uniforms.cut, 0);
    gl.depthMask(false);
    gl.bindTexture(gl.TEXTURE_2D, shade);
    people.forEach((_, i) => drawMesh(shadow, move(SPOTS[i].x, 0, SPOTS[i].z)));
    gl.depthMask(true);
    gl.uniform1f(uniforms.cut, 0.1);
    people.forEach((person, i) => drawPerson(person, SPOTS[i], t, SPOTS[i].turn + (i ? 0 : spin)));
    onLayout(SPOTS.map(({ x, z }) => {
      const at = (y) => {
        const [cx, cy, , cw] = [0, 1, 2, 3].map((r) => view[r] * x + view[4 + r] * y + view[8 + r] * z + view[12 + r]);
        return { x: (cx / cw + 1) / 2 * canvas.clientWidth, y: (1 - cy / cw) / 2 * canvas.clientHeight };
      };
      return { head: at(36), feet: at(0) };
    }));
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (paused || document.hidden || document.body.dataset.page !== 'play' || gl.isContextLost()) return;
    if (!dirty && (still.matches || now - last < FRAME_MS)) return;
    last = now;
    dirty = false;
    draw(now);
  }

  canvas.addEventListener('pointerdown', (e) => canvas.setPointerCapture(e.pointerId));
  canvas.addEventListener('pointermove', (e) => {
    if (!canvas.hasPointerCapture(e.pointerId)) return;
    spin = (spin + e.movementX * 0.6) % 360;
    dirty = true;
  });
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', setup);
  new ResizeObserver(() => { dirty = true; }).observe(canvas);
  setup();
  requestAnimationFrame(frame);

  return {
    /** Do trzech osób. Pierwsza to gracz. */
    setPeople(next) { people = next.slice(0, SPOTS.length); dirty = true; },
    /** Podaje przy każdej klatce, gdzie na ekranie są głowy i stopy, żeby podpisać postacie. */
    onLayout(callback) { onLayout = callback; dirty = true; },
    pause(value) { paused = value; dirty = true; },
  };
})();
