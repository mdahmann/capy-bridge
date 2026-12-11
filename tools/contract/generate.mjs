#!/usr/bin/env node
// Builds contracts/contract.json on the installer's own machine from Capy's published API description.
// This repository does not contain that description or anything copied from it: only this script and the
// policy table (contracts/policy.csv), which name the tools and say what kind each is.
//
//   node tools/contract/generate.mjs --openapi <file>   use a copy of the description you obtained yourself
//   node tools/contract/generate.mjs --fetch            download it from Capy instead; only when asked, never by default
//   node tools/contract/generate.mjs --verify           only check that the contract already here is the pinned one
//
// Nothing is downloaded unless --fetch is given. Whether you may fetch and use the description is between
// you and Capy's terms; read them first.
//
// Both the description and the generated contract are pinned by SHA-256. Anything else stops with a message
// and writes nothing.
import { createHash } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOURCE = 'https://docs.capy.ai/openapi.json', CHECKED = '2026-12-11';
export const DESCRIPTION_SHA256 = 'a608bb76d94c6c9d0261a5dbf25dba4cfb23923bf9edb7c0e4b88fb857275ce2';
export const CONTRACT_SHA256 = 'a5ab7d14d96b0a1beb4e5853228e792663353a6c43138a3986736a3a016b34da';
const MAX_BYTES = 4 * 1024 * 1024, FETCH_MS = 30_000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const METHODS = new Set(['get', 'post', 'patch', 'put', 'delete']);
// Two patterns in the description are ambiguous to some validators and are replaced by equivalent safe ones.
// They are recognised by hash, so this file does not carry them.
const SAFE_PATTERNS = {
  'bee50d6cfb299fb1ff6db8ec357b1bc05965fdb90df5b969754842966916ad42': '^(?:\\/(?:[^~/]|~[01])*)*$',
  '13bebdb43940fcb01800f6c4efd3fe8b14e8714a359f6b20d84b8d27f587faff': '^[+-]?(?:\\d+|\\d*\\.\\d+)(?:[Ee][+-]?\\d+)?$',
};

export class ContractError extends Error {}
const fail = message => { throw new ContractError(message); };

function policyRows(csv) {
  const [header, ...lines] = csv.split(/\r?\n/).filter(Boolean);
  if (header !== 'operation_id,name,category,scope') fail('The policy table has an unexpected header.');
  return lines.map(line => {
    const cells = line.split(',');
    if (cells.length !== 4 || cells.some(cell => !/^[A-Za-z0-9_.-]+$/.test(cell))) fail('The policy table has a malformed row.');
    return { operation_id: cells[0], name: cells[1], category: cells[2], scope: cells[3] };
  });
}

// Python's json.dumps escapes every non-ASCII character; the pinned contract was written that way.
const ascii = text => text.replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

// This project's own rules for single fields, applied whatever the description says. `require` keeps a field
// mandatory (project scope is never left to a default); `deny` removes a field that has not been reviewed.
// A rule that matches nothing stops generation, so a rule can never be silently dropped.
function fieldRules(csv) {
  const [header, ...lines] = csv.split(/\r?\n/).filter(Boolean);
  if (header !== 'operation_id,field,rule') fail('The field policy has an unexpected header.');
  return lines.map(line => {
    const cells = line.split(',');
    if (cells.length !== 3 || cells.some(cell => !/^[A-Za-z0-9_.-]+$/.test(cell)) || !['require', 'deny'].includes(cells[2])) fail('The field policy has a malformed row.');
    return { operation_id: cells[0], field: cells[1], rule: cells[2] };
  });
}
function applyFieldRules(operations, rules) {
  for (const { operation_id, field, rule } of rules) {
    const operation = operations.find(op => op.operation_id === operation_id);
    if (!operation) fail('The field policy names an operation the API description does not have.');
    const parameter = operation.parameters.find(p => p.name === field), inBody = operation.body?.properties && Object.hasOwn(operation.body.properties, field);
    if (!parameter && !inBody) fail('The field policy names a field the API description does not have: ' + operation_id + ' ' + field + '.');
    if (rule === 'require') {
      if (parameter) parameter.required = true;
      if (inBody && !(operation.body.required ??= []).includes(field)) operation.body.required.push(field);
    } else {
      operation.parameters = operation.parameters.filter(p => p.name !== field);
      if (inBody) { delete operation.body.properties[field]; if (operation.body.required) operation.body.required = operation.body.required.filter(key => key !== field); }
    }
  }
}

// Pure: description bytes and policy text in, contract text out. Every operation in the description must have
// a policy row and every row an operation, so a new endpoint is never exposed without review.
export function generate(raw, policyCsv, checked = CHECKED, fieldCsv = 'operation_id,field,rule\n') {
  let spec;
  try { spec = JSON.parse(Buffer.from(raw).toString('utf8')); } catch { fail('The API description is not JSON.'); }
  const rows = policyRows(policyCsv), policies = new Map(rows.map(row => [row.operation_id, row]));
  if (policies.size !== rows.length) fail('The policy table names an operation twice.');
  const schemas = spec?.components?.schemas ?? {}, operations = [];
  for (const [path, methods] of Object.entries(spec?.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!METHODS.has(method)) continue;
      const policy = policies.get(operation.operationId);
      if (!policy) fail('The API description has an operation with no policy row. A new operation needs review before it is offered.');
      policies.delete(operation.operationId);
      let body = operation.requestBody?.content?.['application/json']?.schema;
      if (body && '$ref' in body) body = schemas[body.$ref.split('/').at(-1)];
      operations.push({ ...policy, method: method.toUpperCase(), path, parameters: structuredClone(operation.parameters ?? []),
        body: body ? structuredClone(body) : null, description: operation.summary ?? operation.operationId });
    }
  }
  if (policies.size) fail('The policy table names an operation the API description does not have.');
  applyFieldRules(operations, fieldRules(fieldCsv));
  const selected = {};
  const collect = value => {
    if (Array.isArray(value)) { for (const child of value) collect(child); return; }
    if (!value || typeof value !== 'object') return;
    if (typeof value.pattern === 'string' && Object.hasOwn(SAFE_PATTERNS, sha256(value.pattern))) value.pattern = SAFE_PATTERNS[sha256(value.pattern)];
    if ('$ref' in value) {
      if (!String(value.$ref).startsWith('#/components/schemas/')) fail('The API description refers to a schema outside itself.');
      const name = value.$ref.split('/').at(-1);
      if (!(name in selected)) { selected[name] = structuredClone(schemas[name]); collect(selected[name]); }
    }
    for (const child of Object.values(value)) collect(child);
  };
  collect(operations);
  // Environment values may be given as a reference to a locally staged secret instead of in the call.
  const secretReference = env => {
    env.properties.value.description = 'Nonsecret setting only. Stage credentials locally and use secretRef.';
    env.properties.secretRef = { type: 'string', pattern: '^[a-f0-9]{32}$' };
    env.required = env.required.filter(key => key !== 'value');
    env.oneOf = [{ required: ['value'] }, { required: ['secretRef'] }];
  };
  if (selected.EnvironmentVariableWrite) secretReference(selected.EnvironmentVariableWrite);
  for (const operation of operations) if (operation.operation_id === 'projects.setEnvironmentVariables') secretReference(operation.body.properties.entries.items);
  const tags = [...new Set(Object.values(schemas).flatMap(schema => schema?.properties?._tag?.enum ?? []))].sort();
  const result = { checked, source: SOURCE, sha256: sha256(raw), error_tags: tags, operations, schemas: selected };
  return ascii(JSON.stringify(result, null, 2)).replaceAll('#/components/schemas/', '#/$defs/') + '\n';
}

async function download(fetcher) {
  let response;
  // One fixed HTTPS address, no redirects, no cookies or keys, a time limit. Nothing about this machine is sent.
  try { response = await fetcher(SOURCE, { method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(FETCH_MS), headers: { Accept: 'application/json' } }); }
  catch { fail(`Could not fetch ${SOURCE}. Nothing was written. Check the network, or pass a copy with --openapi <file>.`); }
  if (response.status !== 200) fail(`${SOURCE} answered HTTP ${response.status}. Nothing was written.`);
  // Read with a hard limit rather than trusting a declared length.
  const chunks = []; let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) fail('The API description is larger than expected. Nothing was written.');
      chunks.push(chunk);
    }
  } catch (e) { if (e instanceof ContractError) throw e; fail(`The download from ${SOURCE} did not finish. Nothing was written.`); }
  return Buffer.concat(chunks);
}

// A local copy must be an ordinary file no larger than a download may be. It is opened once and read through
// that handle, so what was checked is what is read.
function readLocal(path) {
  let handle;
  // Opened without blocking, so a pipe with no writer is refused below instead of waiting for one.
  try { handle = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); } catch { fail(`Could not read ${path}. Nothing was written.`); }
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) fail(`${path} is not a regular file. Nothing was written.`);
    if (stat.size > MAX_BYTES) fail('The API description is larger than expected. Nothing was written.');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0, read;
    while (size <= MAX_BYTES && (read = readSync(handle, buffer, size, buffer.length - size, null)) > 0) size += read;
    if (size > MAX_BYTES) fail('The API description is larger than expected. Nothing was written.');
    return buffer.subarray(0, size);
  } catch (e) { if (e instanceof ContractError) throw e; fail(`Could not read ${path}. Nothing was written.`); }
  finally { closeSync(handle); }
}

const TARGET = fileURLToPath(new URL('../../contracts/contract.json', import.meta.url));

// Throws unless the generated contract in place is the pinned one. The build calls this itself.
export function verify(target = TARGET, pinned = CONTRACT_SHA256) {
  let bytes;
  try { bytes = readLocal(target); } catch { fail('contracts/contract.json has not been generated. Run: npm run contract -- --openapi <file>   (see INSTALL.md)'); }
  if (sha256(bytes) !== pinned) fail('contracts/contract.json is not the pinned contract. Delete it and generate it again (see INSTALL.md).');
}

// Writes through a new, uniquely named file beside the target, created exclusively, and removes it on any failure.
export function writeContract(text, target = TARGET) {
  const temporary = target + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o644 });
    renameSync(temporary, target);
  } catch { rmSync(temporary, { force: true }); fail('Could not write contracts/contract.json. Nothing was left behind.'); }
}

// Returns the contract text, or throws ContractError. Writes nothing itself.
export async function build({ openapi, policy, fields, fetcher, pins = { description: DESCRIPTION_SHA256, contract: CONTRACT_SHA256 } }) {
  let raw;
  if (openapi) raw = readLocal(openapi);
  else if (fetcher) raw = await download(fetcher);
  else fail('No API description given. Pass --openapi <file>, or --fetch to download it. Nothing was written.');
  if (sha256(raw) !== pins.description) {
    fail(`The API description ${openapi ? 'in that file' : 'Capy publishes now'} is not the one this release was qualified against ` +
      `(expected SHA-256 ${pins.description}, got ${sha256(raw)}). Nothing was written. ` +
      'A changed description needs review and a new release; it is never accepted silently. See contracts/PROVENANCE.md.');
  }
  const text = generate(raw, policy, CHECKED, fields);
  if (sha256(text) !== pins.contract) fail(`The generated contract is not the pinned one (expected SHA-256 ${pins.contract}, got ${sha256(text)}). Nothing was written.`);
  return text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), at = args.indexOf('--openapi');
  try {
    if (args.includes('--verify')) {
      verify();
    } else {
      if (at >= 0 && !args[at + 1]) fail('--openapi needs a file.');
      if (at >= 0 && args.includes('--fetch')) fail('Give --openapi <file> or --fetch, not both.');
      const text = await build({ openapi: at >= 0 ? args[at + 1] : undefined, fetcher: args.includes('--fetch') ? fetch : undefined, policy: readFileSync(new URL('../../contracts/policy.csv', import.meta.url), 'utf8'),
        fields: readFileSync(new URL('../../contracts/field-policy.csv', import.meta.url), 'utf8') });
      writeContract(text);
      console.log('contracts/contract.json written and verified: ' + CONTRACT_SHA256);
    }
  } catch (e) {
    if (!(e instanceof ContractError)) throw e;
    console.error('contract: ' + e.message);
    process.exit(1);
  }
}
