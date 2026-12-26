'use strict';
/**
 * Zamienia nazwę tagu na wersję aplikacji: v1.2 -> 1.2.0, 1.2.3-beta.1 -> 1.2.3-beta.1.
 * v1.4-2 -> 1.4.2, bo 1.4.0-2 jest starsze niż 1.4.0 i launchery nie pobrałyby tej wersji.
 */
function versionFromTag(tag) {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(tag);
  if (!m) throw new Error(`Tag "${tag}" musi zawierać numer wersji, np. v1.0.0`);
  const fix = !m[3] && /^\d+$/.test(m[4]);
  const base = [m[1], m[2] || 0, m[3] || (fix ? m[4] : 0)].map(Number).join('.');
  return m[4] && !fix ? `${base}-${m[4]}` : base;
}

module.exports = { versionFromTag };
if (require.main === module) console.log(versionFromTag(process.argv[2] || ''));
