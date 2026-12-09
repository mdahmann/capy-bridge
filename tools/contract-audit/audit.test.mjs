import test from 'node:test';
import assert from 'node:assert/strict';
import {audit} from './audit.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const old=()=>({operations:[{operation_id:'messages.send',method:'POST',path:'/api/v1/threads/{threadId}/messages',parameters:[{in:'path',name:'threadId',required:true}],body:{type:'object',properties:{text:{type:'string'},clientKey:{type:'string'}},required:['text']}}]});
const spec=()=>({openapi:'3.1.0',paths:{'/api/v1/threads/{threadId}/messages':{parameters:[{in:'path',name:'threadId',required:true}],post:{operationId:'messages.send',requestBody:{content:{'application/json':{schema:{type:'object',properties:{text:{type:'string'},clientKey:{type:'string'}},required:['text']}}}}}}}});
const post=s=>s.paths['/api/v1/threads/{threadId}/messages'].post;
test('matching pinned and published operations',()=>assert.deepEqual(audit(old(),spec()).summary,{pinned:1,published:1,added:0,removed:0,changed:0,manualReview:0,missingOperationIds:0}));
test('new endpoint is flagged for review, never granted',()=>{const s=spec();s.paths['/api/v1/usage']={get:{operationId:'usage.get'}};const r=audit(old(),s);assert.equal(r.summary.added,1);assert.match(r.added[0].disposition,/do not expose/)});
test('renamed operation is addition plus removal',()=>{const s=spec();post(s).operationId='messages.create';const r=audit(old(),s);assert.equal(r.summary.removed,1);assert.equal(r.summary.added,1)});
test('changed method and route flagged',()=>{const s=spec(),p=post(s);delete s.paths['/api/v1/threads/{threadId}/messages'];s.paths['/api/v2/messages']={put:p};assert.equal(audit(old(),s).changed[0].newRoute,'PUT /api/v2/messages')});
test('parameter addition and newly required field',()=>{const s=spec();post(s).parameters=[{in:'query',name:'limit',required:false}];const schema=post(s).requestBody.content['application/json'].schema;schema.required.push('clientKey');const x=audit(old(),s).changed[0];assert.deepEqual(x.parameters.added,['query:limit']);assert.deepEqual(x.body.newlyRequired,['clientKey'])});
test('required added and removed properties',()=>{const s=spec();const schema=post(s).requestBody.content['application/json'].schema;delete schema.properties.clientKey;schema.properties.delivery={type:'string'};schema.required.push('delivery');const x=audit(old(),s).changed[0].body;assert.deepEqual(x.added,['delivery']);assert.deepEqual(x.removed,['clientKey']);assert.deepEqual(x.newlyRequired,['delivery'])});
test('local refs and allOf at top level',()=>{const s=spec();const body=post(s).requestBody;const schema=body.content['application/json'].schema;s.components={schemas:{Base:schema,Extended:{allOf:[{$ref:'#/components/schemas/Base'},{properties:{files:{type:'array'}}}]}}};body.content['application/json'].schema={$ref:'#/components/schemas/Extended'};assert.deepEqual(audit(old(),s).changed[0].body.added,['files'])});
test('schema reference siblings cannot silently discard added or required fields',()=>{
  for (const chained of [false,true]) {
    const s=spec(),body=post(s).requestBody.content['application/json'];
    s.components={schemas:{Base:body.schema,Extended:{$ref:'#/components/schemas/Base',properties:{newField:{type:'string'}},required:['newField']}}};
    body.schema=chained?{$ref:'#/components/schemas/Extended'}:s.components.schemas.Extended;
    const report=audit(old(),s);
    assert.equal(report.summary.manualReview,1);
    assert.match(report.manualReview[0].reason,/reference siblings/);
  }
});
test('path parameter overridden by operation parameter',()=>{const s=spec();post(s).parameters=[{in:'path',name:'threadId',required:true}];assert.equal(audit(old(),s).summary.changed,0)});
test('unsupported complex body requires manual review',()=>{const s=spec();post(s).requestBody.content['application/json'].schema={oneOf:[{type:'string'},{type:'number'}]};assert.equal(audit(old(),s).summary.manualReview,1)});
test('external ref requires manual review',()=>{const s=spec();post(s).requestBody.content['application/json'].schema={$ref:'https://example.invalid/schema'};assert.equal(audit(old(),s).summary.manualReview,1)});
test('duplicate operation IDs fail rather than overwrite',()=>{const s=spec();s.paths['/other']={post:{operationId:'messages.send'}};assert.throws(()=>audit(old(),s),/Duplicate/)});
test('empty or malformed inputs fail',()=>{assert.throws(()=>audit({operations:[]},spec()),/no operations/);assert.throws(()=>audit(old(),{}),/OpenAPI/)});
test('unnamed HTTP route flagged',()=>{const s=spec();s.paths['/other']={get:{}};assert.deepEqual(audit(old(),s).missingOperationIds,['GET /other'])});

test('unsupported body retains changed route in manual review',()=>{const s=spec(),p=post(s);delete s.paths['/api/v1/threads/{threadId}/messages'];s.paths['/other']={put:p};p.requestBody.content['application/json'].schema={type:'array'};const r=audit(old(),s);assert.equal(r.manualReview[0].newRoute,'PUT /other')});
test('malformed required fields never report clean',()=>{const s=spec();post(s).requestBody.content['application/json'].schema.required='text';assert.equal(audit(old(),s).summary.manualReview,1)});
test('malformed path item fails closed',()=>{const s=spec();s.paths['/other']=null;assert.throws(()=>audit(old(),s),/Invalid OpenAPI path item/)});
test('CLI returns auditable hashes and distinguishes match, drift and invalid input',()=>{const dir=mkdtempSync(join(tmpdir(),'capy-audit-'));try{const a=join(dir,'pinned.json'),b=join(dir,'openapi.json'),cli=fileURLToPath(new URL('./audit.mjs',import.meta.url));writeFileSync(a,JSON.stringify(old()));writeFileSync(b,JSON.stringify(spec()));const run=()=>spawnSync(process.execPath,[cli,a,b,'--check'],{encoding:'utf8'});let r=run();assert.equal(r.status,0);assert.match(JSON.parse(r.stdout).inputs.pinnedSha256,/^[a-f0-9]{64}$/);const s=spec();s.paths['/new']={get:{operationId:'new.get'}};writeFileSync(b,JSON.stringify(s));r=run();assert.equal(r.status,1);assert.equal(JSON.parse(r.stdout).summary.added,1);writeFileSync(b,'invalid');assert.equal(run().status,2)}finally{rmSync(dir,{recursive:true,force:true})}});
