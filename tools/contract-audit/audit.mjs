import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const HTTP = new Set(['get','post','put','patch','delete','head','options','trace']);
function resolve(node, document, bodySchema = false) {
  const seen = new Set();
  while (node?.$ref) {
    // In OpenAPI 3.1 a schema's $ref siblings also apply. Resolving only the reference would
    // silently discard additional properties or required fields. Leave composition to review.
    if (bodySchema && Object.keys(node).some(k => !['$ref', 'description', 'summary', 'title', '$comment'].includes(k))) {
      throw new Error('Schema reference siblings require manual review');
    }
    const ref = node.$ref;
    if (!ref.startsWith('#/') || seen.has(ref)) throw new Error(`Unresolved or cyclic reference: ${ref}`);
    seen.add(ref);
    node = ref.slice(2).split('/').reduce((v,k)=>v?.[k.replaceAll('~1','/').replaceAll('~0','~')],document);
    if (!node) throw new Error(`Missing reference: ${ref}`);
  }
  return node;
}
function paramMap(list) {
  const m = new Map();
  for (const p of list) {
    if (!p?.in || !p?.name) throw new Error('Invalid parameter');
    m.set(`${p.in}:${p.name}`, !!p.required || p.in==='path');
  }
  return m;
}
function fields(schema, document, seen = new Set()) {
  if (schema == null) return new Map();
  const s = resolve(schema, document, true);
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Unsupported body schema');
  if (s.type !== undefined && s.type !== 'object') throw new Error('Non-object body requires manual review');
  if (s.properties !== undefined && (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties))) throw new Error('Invalid body properties');
  if (s.required !== undefined && (!Array.isArray(s.required) || !s.required.every(k=>typeof k==='string'))) throw new Error('Invalid required fields');
  if (seen.has(s)) throw new Error('Recursive top-level body schema');
  const next = new Set([...seen,s]);
  if (s.oneOf || s.anyOf || s.not || s.if || s.patternProperties) throw new Error('Complex body shape requires manual review');
  const m = new Map();
  for (const part of s.allOf??[]) for (const [k,required] of fields(part,document,next)) m.set(k, (m.get(k)??false)||required);
  const required = new Set(s.required??[]);
  for (const k of Object.keys(s.properties??{})) m.set(k,(m.get(k)??false)||required.has(k));
  for (const k of required) m.set(k,true);
  return m;
}
function difference(oldFields,newFields) {
  return {added:[...newFields.keys()].filter(k=>!oldFields.has(k)).sort(),removed:[...oldFields.keys()].filter(k=>!newFields.has(k)).sort(),newlyRequired:[...newFields].filter(([k,v])=>v&&!oldFields.get(k)).map(([k])=>k).sort(),noLongerRequired:[...oldFields].filter(([k,v])=>v&&newFields.has(k)&&!newFields.get(k)).map(([k])=>k).sort()};
}
function hasChanges(diff){return Object.values(diff).some(a=>a.length)}
const endpoint=(method,path)=>`${method.toUpperCase()} ${path}`;
function indexOld(pinned) {
  if (!Array.isArray(pinned.operations)||!pinned.operations.length) throw new Error('Pinned contract has no operations');
  const index=new Map();
  for (const op of pinned.operations) {
    if (!op.operation_id||!HTTP.has(op.method?.toLowerCase())||!op.path?.startsWith('/')) throw new Error('Invalid pinned operation');
    if(index.has(op.operation_id)) throw new Error(`Duplicate pinned operation ID: ${op.operation_id}`);
    index.set(op.operation_id,op);
  }
  return index;
}
function indexLive(spec){
  if (!spec.openapi||!spec.paths||typeof spec.paths!=='object') throw new Error('Expected an OpenAPI document with paths');
  const index=new Map(), missingIds=[];
  for(const [path,raw] of Object.entries(spec.paths)){
    const item=resolve(raw,spec);
    if (!path.startsWith('/') || !item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid OpenAPI path item');
    for(const [method,op] of Object.entries(item)){
      if(!HTTP.has(method)) continue;
      if(!op || typeof op !== 'object' || Array.isArray(op)) throw new Error('Invalid OpenAPI operation');
      if(!op.operationId){missingIds.push(endpoint(method,path));continue;}
      if(index.has(op.operationId))throw new Error(`Duplicate live operation ID: ${op.operationId}`);
      // Operation-level definitions override matching path-level parameters.
      const parameters=[...(item.parameters??[]),...(op.parameters??[])].map(p=>resolve(p,spec));
      index.set(op.operationId,{...op,method,path,parameters});
    }
  }
  if(!index.size)throw new Error('OpenAPI document has no named operations');
  return {index,missingIds};
}
export function audit(pinned,spec){
  const old=indexOld(pinned), {index:live,missingIds}=indexLive(spec);
  const added=[],removed=[],changed=[],manualReview=[];
  for(const [id,op] of live) if(!old.has(id))added.push({id,endpoint:endpoint(op.method,op.path),disposition:'review; do not expose automatically'});
  for(const [id,before] of old){
    const after=live.get(id);
    if(!after){removed.push({id,endpoint:endpoint(before.method,before.path)});continue;}
    const oldRoute=endpoint(before.method,before.path),newRoute=endpoint(after.method,after.path);
    try{
      const parameters=difference(paramMap(before.parameters??[]),paramMap(after.parameters));
      const rb=resolve(after.requestBody,spec);
      const liveBody=rb?.content?.['application/json']?.schema;
      if(rb&&!liveBody)throw new Error('Non-JSON or missing request body schema');
      const body=difference(fields(before.body,pinned),fields(liveBody,spec));
      if(oldRoute!==newRoute||hasChanges(parameters)||hasChanges(body))changed.push({id,oldRoute,newRoute,parameters,body});
    }catch(e){manualReview.push({id,oldRoute,newRoute,reason:e.message});}
  }
  const byId=(a,b)=>a.id.localeCompare(b.id);
  return {summary:{pinned:old.size,published:live.size,added:added.length,removed:removed.length,changed:changed.length,manualReview:manualReview.length,missingOperationIds:missingIds.length},added:added.sort(byId),removed:removed.sort(byId),changed:changed.sort(byId),manualReview:manualReview.sort(byId),missingOperationIds:missingIds.sort(),limitations:['Compares operation IDs, HTTP routes, and top-level parameter/body property presence and requiredness.','Does not compare nested field types, enums, defaults, response schemas, auth, semantics, or bridge-specific gating. Human review remains required.','New upstream operations are never enabled by this report.']};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const args=process.argv.slice(2), strict=args.includes('--check'), files=args.filter(x=>x!=='--check');
    if(files.length!==2)throw new Error('Usage: node audit.mjs PINNED_CONTRACT.json OPENAPI.json [--check]');
    const bytes=files.map(f=>readFileSync(f));
    const report=audit(...bytes.map(b=>JSON.parse(b.toString('utf8'))));
    const [pinnedSha256,publishedSha256]=bytes.map(b=>createHash('sha256').update(b).digest('hex'));
    console.log(JSON.stringify({inputs:{pinnedSha256,publishedSha256},...report},null,2));
    if(strict&&['added','removed','changed','manualReview','missingOperationIds'].some(k=>report.summary[k]))process.exitCode=1;
  }catch(e){console.error(e.message);process.exitCode=2;}
}
