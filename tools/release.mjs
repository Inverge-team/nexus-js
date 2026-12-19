// Prepare a release on dev — the one place a version is bumped:
//
//   node tools/release.mjs minor        # 1.14.0 → 1.15.0  (new features)
//   node tools/release.mjs patch        # 1.14.0 → 1.14.1  (fixes)
//   node tools/release.mjs major        # 1.14.0 → 2.0.0   (breaking changes)
//   node tools/release.mjs 1.15.0-rc.1  # an exact version
//
// Sets `version` in package.json and renames
// CHANGELOG.md's `## Unreleased` section to the new version. Then commit, push
// dev and merge dev → main: release.yml tests and publishes it. Refuses without
// release notes under `## Unreleased`.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const die = (m) => {
  console.error(m);
  process.exit(1);
};

const [bump] = process.argv.slice(2);
if (!bump) die('Usage: node tools/release.mjs patch|minor|major|<x.y.z>');
const pkgPath = join(root, 'package.json');
const pkgText = readFileSync(pkgPath, 'utf8');
const current = JSON.parse(pkgText).version;
const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current);
if (!m) die(`package.json version "${current}" is not x.y.z.`);
const [maj, min, pat] = m.slice(1).map(Number);
const next = { major: `${maj + 1}.0.0`, minor: `${maj}.${min + 1}.0`, patch: `${maj}.${min}.${pat + 1}` }[bump] ?? bump;
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(next)) die(`Unknown bump "${bump}" — use patch, minor, major or x.y.z.`);
if (next === current) die(`package.json is already ${next}.`);

const clPath = join(root, 'CHANGELOG.md');
const changelog = readFileSync(clPath, 'utf8');
if (!/^## Unreleased\s*$/m.test(changelog)) die('CHANGELOG.md has no "## Unreleased" section. Write the release notes under one at the top first.');
if (new RegExp(`^## ${next.replace(/\./g, '\\.')}\\s*$`, 'm').test(changelog)) die(`CHANGELOG.md already has a "## ${next}" section.`);

// Only the version line changes — the file's formatting is kept.
writeFileSync(pkgPath, pkgText.replace(/^(\s*"version":\s*)"[^"]*"/m, `$1"${next}"`));
writeFileSync(clPath, changelog.replace(/^## Unreleased\s*$/m, `## ${next}`));
console.log(`${current} → ${next} (package.json, CHANGELOG.md).`);
console.log('Next: commit, push dev, merge dev → main — release.yml tests and publishes it.');
