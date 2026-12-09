// The contract generator, on a made-up API description. No real description is in this repository, and
// these tests download nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { build, CONTRACT_SHA256, ContractError, DESCRIPTION_SHA256, generate, SOURCE, verify, writeContract } from '../tools/contract/generate.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const POLICY = 'operation_id,name,category,scope\nwidgets.list,demo_widgets_list,read,global\nwidgets.create,demo_widget_create,write,project\n';
const spec = () => ({ openapi: '3.1.0', info: { title: 'Synthetic', version: '0' },
  paths: { '/v0/widgets': {
    get: { operationId: 'widgets.list', summary: 'Synthetic list', parameters: [{ name: 'limit', in: 'query', schema: { type: 'string' }, required: false }] },
    post: { operationId: 'widgets.create', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/WidgetInput' } } } } },
    parameters: [] } },
  components: { schemas: {
    WidgetInput: { type: 'object', required: ['label'], properties: { label: { type: 'string' }, shape: { $ref: '#/components/schemas/Shape' } } },
    Shape: { type: 'string', enum: ['round', 'square'] }, Unused: { type: 'object' },
    Refusal: { type: 'object', properties: { _tag: { type: 'string', enum: ['demo/Refused'] } } } } } });
const bytes = value => Buffer.from(JSON.stringify(value));
const pinsFor = raw => ({ description: sha(raw), contract: sha(generate(raw, POLICY)) });
const answer = (body, init = {}) => async () => new Response(body, { status: 200, ...init });

test('the generator reduces a description to the policy table\'s operations and the schemas they use', () => {
  const raw = bytes(spec()), contract = JSON.parse(generate(raw, POLICY));
  assert.deepEqual([contract.source, contract.sha256, contract.error_tags], [SOURCE, sha(raw), ['demo/Refused']]);
  assert.deepEqual(contract.operations.map(op => [op.operation_id, op.name, op.category, op.scope, op.method, op.path, op.description]), [
    ['widgets.list', 'demo_widgets_list', 'read', 'global', 'GET', '/v0/widgets', 'Synthetic list'],
    ['widgets.create', 'demo_widget_create', 'write', 'project', 'POST', '/v0/widgets', 'widgets.create']]);
  assert.deepEqual(contract.operations[1].body.properties.shape, { $ref: '#/$defs/Shape' });
  assert.deepEqual(Object.keys(contract.schemas), ['Shape']);
  assert.equal(generate(raw, POLICY), generate(raw, POLICY));
});

test('an operation without a policy row, or a row without an operation, stops generation', () => {
  const extra = spec(); extra.paths['/v0/gadgets'] = { delete: { operationId: 'gadgets.delete' } };
  assert.throws(() => generate(bytes(extra), POLICY), ContractError);
  assert.throws(() => generate(bytes(spec()), POLICY + 'gone.away,demo_gone,read,global\n'), ContractError);
  assert.throws(() => generate(bytes(spec()), POLICY + 'widgets.list,demo_again,read,global\n'), ContractError);
  assert.throws(() => generate(Buffer.from('not json'), POLICY), ContractError);
  const outside = spec(); outside.components.schemas.WidgetInput.properties.shape = { $ref: 'https://elsewhere.example/schema.json' };
  assert.throws(() => generate(bytes(outside), POLICY), /outside itself/);
});

test('a local file is accepted only when it is the pinned description, and is checked before it is parsed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = bytes(spec()), good = join(dir, 'good.json'), other = join(dir, 'other.json'), garbage = join(dir, 'garbage.json');
  writeFileSync(good, raw); writeFileSync(other, bytes({ ...spec(), info: { title: 'Changed', version: '1' } })); writeFileSync(garbage, 'not json at all');
  assert.equal(await build({ openapi: good, policy: POLICY, pins: pinsFor(raw) }), generate(raw, POLICY));
  await assert.rejects(build({ openapi: other, policy: POLICY, pins: pinsFor(raw) }), /is not the one this release was qualified against .* Nothing was written/);
  // Unparseable bytes are refused for their hash; the parser never sees them.
  await assert.rejects(build({ openapi: garbage, policy: POLICY, pins: pinsFor(raw) }), /is not the one this release was qualified against/);
  await assert.rejects(build({ openapi: join(dir, 'missing.json'), policy: POLICY, pins: pinsFor(raw) }), /Could not read/);
  await assert.rejects(build({ openapi: good, policy: POLICY, pins: { description: sha(raw), contract: 'f'.repeat(64) } }), /generated contract is not the pinned one/);
});

test('nothing is downloaded unless asked, and a download is one plain request to one fixed address', async () => {
  const raw = bytes(spec()), pins = pinsFor(raw), calls = [];
  await assert.rejects(build({ policy: POLICY, pins }), /No API description given/);
  const fetcher = async (url, init) => { calls.push([url, init]); return new Response(raw); };
  assert.equal(await build({ policy: POLICY, pins, fetcher }), generate(raw, POLICY));
  const [[url, init]] = calls;
  assert.equal(calls.length, 1);
  assert.deepEqual([url, init.method, init.redirect, init.credentials, init.headers], ['https://docs.capy.ai/openapi.json', 'GET', 'error', 'omit', { Accept: 'application/json' }]);
  assert.ok(init.signal instanceof AbortSignal);
});

test('a failed, redirected, refused, oversized or changed download writes nothing and says why', async () => {
  const raw = bytes(spec()), pins = pinsFor(raw);
  await assert.rejects(build({ policy: POLICY, pins, fetcher: async () => { throw new TypeError('network'); } }), /Could not fetch .* Nothing was written/);
  await assert.rejects(build({ policy: POLICY, pins, fetcher: answer('moved', { status: 302, headers: { Location: 'https://elsewhere.example/' } }) }), /answered HTTP 302/);
  await assert.rejects(build({ policy: POLICY, pins, fetcher: answer('no', { status: 503 }) }), /answered HTTP 503/);
  await assert.rejects(build({ policy: POLICY, pins, fetcher: answer(Buffer.alloc(4 * 1024 * 1024 + 1, 32)) }), /larger than expected/);
  await assert.rejects(build({ policy: POLICY, pins, fetcher: answer(bytes({ ...spec(), openapi: '3.1.1' })) }), /Capy publishes now is not the one this release was qualified against/);
});

test('the command line refuses to run without an input, and the pins are fixed in the script', t => {
  const tool = fileURLToPath(new URL('../tools/contract/generate.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
  const none = run();
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^contract: No API description given\. Pass --openapi <file>, or --fetch to download it\. Nothing was written\.\n$/);
  assert.equal(run('--openapi').status, 1);
  assert.match(run('--openapi', 'x.json', '--fetch').stderr, /not both/);
  const dir = mkdtempSync(join(tmpdir(), 'contract-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'synthetic.json'), bytes(spec()));
  const wrong = run('--openapi', join(dir, 'synthetic.json'));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, new RegExp('expected SHA-256 ' + DESCRIPTION_SHA256));
  assert.match(DESCRIPTION_SHA256 + CONTRACT_SHA256, /^[0-9a-f]{128}$/);
  // The contract the suite is running against is the pinned one; the pretest step has already insisted on it.
  assert.equal(sha(readFileSync(new URL('../contracts/contract.json', import.meta.url))), CONTRACT_SHA256);
});

test('the repository itself carries no API description and no generated contract', () => {
  const ignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(ignore, /^contracts\/contract\.json$/m);
  assert.match(ignore, /^dist\/$/m);
  const manifest = readFileSync(new URL('../MANIFEST.sha256', import.meta.url), 'utf8');
  for (const path of ['contracts/contract.json', 'openapi', 'dist/', '.map']) assert.equal(manifest.includes(path), false, path);
});

test('a local description must be a regular file within the size limit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = bytes(spec()), pins = pinsFor(raw);
  mkdirSync(join(dir, 'folder'));
  await assert.rejects(build({ openapi: join(dir, 'folder'), policy: POLICY, pins }), /not a regular file|Could not read/);
  writeFileSync(join(dir, 'huge.json'), Buffer.alloc(4 * 1024 * 1024 + 1, 32));
  await assert.rejects(build({ openapi: join(dir, 'huge.json'), policy: POLICY, pins }), /larger than expected/);
  // A named pipe nobody writes to is refused at once, not waited on.
  if (process.platform !== 'win32' && spawnSync('mkfifo', [join(dir, 'pipe.json')]).status === 0) {
    const started = Date.now();
    await assert.rejects(build({ openapi: join(dir, 'pipe.json'), policy: POLICY, pins }), /not a regular file/);
    assert.ok(Date.now() - started < 2000);
    const tool = fileURLToPath(new URL('../tools/contract/generate.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [tool, '--openapi', join(dir, 'pipe.json')], { encoding: 'utf8', timeout: 5000 });
    assert.deepEqual([run.status, run.signal], [1, null]);
    assert.match(run.stderr, /not a regular file/);
  }
  // A link to an ordinary file is read as that file and still held to the hash.
  writeFileSync(join(dir, 'good.json'), raw); symlinkSync(join(dir, 'good.json'), join(dir, 'link.json'));
  assert.equal(await build({ openapi: join(dir, 'link.json'), policy: POLICY, pins }), generate(raw, POLICY));
});

test('the contract is written through an exclusive temporary file that never outlives a failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'contract.json');
  writeContract('first\n', target); writeContract('second\n', target);
  assert.equal(readFileSync(target, 'utf8'), 'second\n');
  assert.deepEqual(readdirSync(dir), ['contract.json']);
  // The destination cannot be replaced (it is a non-empty folder): the write fails and leaves no temporary file.
  mkdirSync(join(dir, 'blocked')); writeFileSync(join(dir, 'blocked', 'keep'), 'x');
  assert.throws(() => writeContract('third\n', join(dir, 'blocked')), ContractError);
  assert.deepEqual(readdirSync(dir).sort(), ['blocked', 'contract.json']);
  assert.throws(() => writeContract('fourth\n', join(dir, 'no-such-folder', 'contract.json')), ContractError);
});

test('the pin check is part of the build itself, not only of the step before it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => verify(join(dir, 'absent.json')), /has not been generated/);
  writeFileSync(join(dir, 'other.json'), '{}');
  assert.throws(() => verify(join(dir, 'other.json')), /is not the pinned contract/);
  assert.doesNotThrow(() => verify());
  const source = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  assert.ok(source.indexOf('verify()') > 0 && source.indexOf('verify()') < source.indexOf('await build('));
  assert.equal(existsSync(new URL('../contracts/contract.json', import.meta.url)), true);
});

test('the field policy keeps a field mandatory or removes it, whatever the description says, and never matches nothing', () => {
  const loose = spec();
  loose.paths['/v0/widgets'].get.parameters.push({ name: 'groupId', in: 'query', schema: { type: 'string' }, required: false });
  loose.components.schemas.WidgetInput.properties.groupId = { type: 'string' };
  loose.components.schemas.WidgetInput.properties.ownerHint = { type: 'string' };
  const rules = 'operation_id,field,rule\nwidgets.list,groupId,require\nwidgets.create,groupId,require\nwidgets.create,ownerHint,deny\n';
  const open = JSON.parse(generate(bytes(loose), POLICY)), held = JSON.parse(generate(bytes(loose), POLICY, undefined, rules));
  assert.equal(open.operations[0].parameters.find(p => p.name === 'groupId').required, false);
  assert.equal(held.operations[0].parameters.find(p => p.name === 'groupId').required, true);
  assert.deepEqual(open.operations[1].body.required, ['label']);
  assert.deepEqual(held.operations[1].body.required, ['label', 'groupId']);
  assert.equal('ownerHint' in open.operations[1].body.properties, true);
  assert.equal('ownerHint' in held.operations[1].body.properties, false);
  for (const bad of ['widgets.list,absent,require', 'gone.away,groupId,require', 'widgets.create,absent,deny', 'widgets.list,groupId,allow', 'widgets.list,groupId']) {
    assert.throws(() => generate(bytes(loose), POLICY, undefined, 'operation_id,field,rule\n' + bad + '\n'), ContractError, bad);
  }
  assert.throws(() => generate(bytes(loose), POLICY, undefined, 'wrong,header\n'), ContractError);
});
