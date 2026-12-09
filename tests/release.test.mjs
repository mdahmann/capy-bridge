// What the release documents state, checked against the files beside them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const bytes = path => readFileSync(new URL(path, ROOT)), text = path => bytes(path).toString('utf8');

test('the notices reproduce the licence of every package the Worker bundles, at the pinned version', () => {
  const lock = JSON.parse(text('package-lock.json')).packages, notices = text('THIRD-PARTY-NOTICES.md');
  const runtime = Object.entries(lock).filter(([path, entry]) => path && !entry.dev);
  assert.deepEqual(runtime.map(([path]) => path).sort(), ['node_modules/@modelcontextprotocol/core', 'node_modules/@modelcontextprotocol/server', 'node_modules/zod']);
  for (const [path, entry] of runtime) {
    assert.ok(notices.includes('## ' + path.replace('node_modules/', '') + ' ' + entry.version + '\n\nLicence: ' + entry.license), path);
    const file = readdirSync(new URL(path + '/', ROOT)).find(name => /^licen[cs]e/i.test(name));
    assert.ok(notices.includes(text(path + '/' + file).trim()), 'the licence text of ' + path);
  }
});

test('the provenance note carries the pinned hashes the generator enforces, and the schema file as shipped', async () => {
  const note = text('contracts/PROVENANCE.md'), { CONTRACT_SHA256, DESCRIPTION_SHA256 } = await import('../tools/contract/generate.mjs');
  assert.ok(note.includes(DESCRIPTION_SHA256) && note.includes(CONTRACT_SHA256));
  const path = 'contracts/capy-activity-summary.schema.json';
  assert.ok(note.includes(createHash('sha256').update(bytes(path)).digest('hex')), path);
  assert.ok(note.includes('Size: ' + bytes(path).length + ' bytes'), path);
});

test('package metadata pins exact versions and runs no install script', () => {
  const pkg = JSON.parse(text('package.json'));
  for (const version of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const name of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(name in pkg.scripts, false);
  // The steps that run before tests and builds only check a local file; none of them can download.
  for (const name of ['pretest', 'pretest:serial', 'prebuild']) assert.equal(pkg.scripts[name], 'node tools/contract/generate.mjs --verify');
  for (const script of Object.values(pkg.scripts)) assert.equal(script.includes('--fetch'), false);
});
