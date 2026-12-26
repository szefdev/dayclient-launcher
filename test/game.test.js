'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { rulesAllow, parseMaven, resolveLibraries, layout, buildCommand, defaultMemoryMb } = require('../src/main/game');
const { versionFromTag } = require('../scripts/release-version');
const { parseRedirect } = require('../src/main/auth');

test('reguły systemów', () => {
  const win = { osName: 'windows', arch: 'x86_64' };
  assert.equal(rulesAllow(undefined, win), true);
  assert.equal(rulesAllow([{ action: 'allow', os: { name: 'osx' } }], win), false);
  assert.equal(rulesAllow([{ action: 'allow' }, { action: 'disallow', os: { name: 'windows' } }], win), false);
  assert.equal(rulesAllow([{ action: 'allow', features: { is_demo_user: true } }], win), false);
});

test('ścieżki Maven', () => {
  assert.equal(parseMaven('org.lwjgl:lwjgl:3.3.3:natives-windows').path, 'org/lwjgl/lwjgl/3.3.3/lwjgl-3.3.3-natives-windows.jar');
});

test('ASM z Fabrica wypiera wersję z Minecrafta', () => {
  const libs = resolveLibraries(
    [{ name: 'org.ow2.asm:asm:9.9', url: 'https://maven.fabricmc.net/' }],
    [{ name: 'org.ow2.asm:asm:9.6', downloads: { artifact: { path: 'org/ow2/asm/asm/9.6/asm-9.6.jar', url: 'x' } } }],
  );
  assert.deepEqual(libs.map((l) => l.url), ['https://maven.fabricmc.net/org/ow2/asm/asm/9.9/asm-9.9.jar']);
});

test('komenda startowa', () => {
  const { args } = buildCommand({
    dirs: layout('/r'), java: 'java', classpath: ['/a.jar', '/b.jar'],
    vanilla: {
      assetIndex: { id: '29' },
      arguments: {
        jvm: ['-cp', '${classpath}'],
        game: ['--username', '${auth_player_name}', { rules: [{ action: 'allow', features: { is_demo_user: true } }], value: '--demo' }],
      },
    },
    fabric: { id: 'f', mainClass: 'Main', arguments: { jvm: [], game: [] } },
  }, { account: { name: 'Gracz', id: '1', accessToken: 't' }, memoryMb: 4096 });
  assert.deepEqual(args, ['-Xmx4096M', '-Xms1024M', '-cp', ['/a.jar', '/b.jar'].join(path.delimiter), 'Main', '--username', 'Gracz']);
});

test('domyślna pamięć', () => {
  const gb = 1024 ** 3;
  assert.equal(defaultMemoryMb(4 * gb), 2048);
  assert.equal(defaultMemoryMb(32 * gb), 4096);
});

test('wersja z tagu', () => {
  assert.equal(versionFromTag('v1.2.3'), '1.2.3');
  assert.equal(versionFromTag('1.4'), '1.4.0');
  assert.equal(versionFromTag('v2'), '2.0.0');
  assert.equal(versionFromTag('v2.0.0-beta.1'), '2.0.0-beta.1');
  assert.equal(versionFromTag('v1.4-2'), '1.4.2');
  assert.throws(() => versionFromTag('pierwsza'));
});

test('adres powrotny logowania', () => {
  assert.equal(parseRedirect('https://login.live.com/oauth20_authorize.srf?code=x'), null);
  assert.equal(parseRedirect('https://login.live.com/oauth20_desktop.srf?code=M.1').code, 'M.1');
  assert.equal(parseRedirect('https://login.live.com/oauth20_desktop.srf?error=access_denied').error, 'access_denied');
});
