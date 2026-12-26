'use strict';
/** Zamienia nazwę tagu na wersję aplikacji: v1.2 -> 1.2.0, 1.2.3-beta.1 -> 1.2.3-beta.1 */
function versionFromTag(tag) {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(tag);
  if (!m) throw new Error(`Tag "${tag}" musi zawierać numer wersji, np. v1.0.0`);
  const base = [m[1], m[2] || 0, m[3] || 0].map(Number).join('.');
  return m[4] ? `${base}-${m[4]}` : base;
}

module.exports = { versionFromTag };
if (require.main === module) console.log(versionFromTag(process.argv[2] || ''));
