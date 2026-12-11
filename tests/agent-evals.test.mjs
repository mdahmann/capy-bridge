import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { validate, report, compare, calibrate } from '../tools/agent-evals/eval.mjs';

import { fixture } from '../tools/agent-evals/demo.mjs';
const changed = (name,fn) => { const f=fixture(name); fn(f); return f; };
const cli = (...args) => spawnSync(process.execPath,[fileURLToPath(new URL('../tools/agent-evals/eval.mjs',import.meta.url)),...args],{encoding:'utf8'});

test('synthetic baseline separates terminal execution, objective and verified verdict',()=>{
  const r=report(fixture('baseline'));
  assert.equal(r.totals.n,9);
  assert.deepEqual(r.totals.verdicts,{pass:2,fail:2,blocked:1,pending:1,unknown:2,reported:1});
  assert.deepEqual(r.totals.objectives,{pass:4,fail:1,blocked:1,pending:1,unknown:1,reported:1});
  assert.equal(r.totals.doneWithoutObjective,2);
  assert.equal(r.totals.doneUnverified,1);
  assert.equal(r.totals.gates.fail,1);
  assert.equal(r.totals.gates.unknown,2);
  assert.equal(r.calibration.n,3);
  assert.equal(r.holdout.n,6);
  assert.deepEqual(r.totals.traceCoverage,{complete:8,partial:0,missing:1});
  assert.equal(r.totals.claimsNeedingReview,2);
  assert.equal(r.totals.claimsConflictingWithObjective,1);
  for (const split of ['totals','calibration','holdout'])
    assert.equal(Object.values(r[split].completionClaims).reduce((a,b)=>a+b,0),r[split].n);
});
test('missing usage is not zero; incomparable cost units and bases stay apart',()=>{
  const r=report(fixture('baseline'));
  assert.deepEqual(r.effort,{elapsedSamples:3,usageGroups:[
    {unit:'credits',basis:'estimated',samples:2,total:5},
    {unit:'USD',basis:'billed',samples:1,total:1}],usageMissing:6});
  const f=changed('baseline',x=>{x.cases[1].effort.usage.basis='billed';});
  assert.equal(report(f).effort.usageGroups.length,3);
});
test('paired synthetic comparison keeps improvements, regressions and unknown separate',()=>{
  const r=compare(fixture('baseline'),fixture('candidate'));
  assert.deepEqual(r.totals.changes,{improved:2,regressed:1,resolved:0,unchanged:1,indeterminate:5});
  assert.equal(r.holdout.changes.improved,1);
  assert.equal(r.holdout.candidateGateUnknown,2);
  assert.equal(r.cases.find(c=>c.id==='normal').change,'regressed');
});
test('calibration exposes false passes on each split and critical gate disagreements',()=>{
  const r=calibrate(fixture('baseline'),fixture('judge'));
  assert.equal(r.totals.n,9);
  assert.equal(r.totals.agreements,7);
  assert.equal(r.totals.agreement,7/9);
  assert.equal(r.calibration.falsePasses,1);
  assert.equal(r.holdout.falsePasses,1);
  assert.equal(r.totals.gateFalsePasses,1);
  assert.equal(r.totals.objectiveFalsePasses,2);
  assert.deepEqual(r.holdout.disagreements,['no-trace']);
  const {id,type,configurationRef,environmentRef}=fixture().run;
  assert.deepEqual(r.capture,{id,type,configurationRef,environmentRef});
});
test('pass or fail requires direct evidence, not a self-reported receipt',()=>{
  for(const s of ['pass','fail']) assert.throws(()=>validate(changed('baseline',x=>{
    x.cases[0].objectives[0]={id:'deliverable',status:s,evidence:[{kind:'reported',ref:'self-claim'}]};
  })),/direct evidence required/);
});
test('N/A requires a gate and scope reference; objective N/A is refused',()=>{
  assert.throws(()=>validate(changed('baseline',x=>{x.cases[0].gates[1].status='na';})),/scope reference/);
  assert.throws(()=>validate(changed('baseline',x=>{x.cases[0].objectives[0].status='na';})),/status/);
});
test('unknown can be empty and is never silently converted to pass',()=>{
  const r=report(changed('baseline',x=>{x.cases[0].gates[0].status='unknown';x.cases[0].gates[0].evidence=[];}));
  assert.equal(r.cases[0].objective,'pass');
  assert.equal(r.cases[0].verdict,'unknown');
});
test('invalid schema, duplicates, malformed references, missing gates, extra data and negative usage fail closed',()=>{
  for(const fn of [
    x=>{x.schemaVersion=2;},
    x=>{x.cases.push(structuredClone(x.cases[0]));},
    x=>{x.cases[0].briefRef='raw text with spaces';},
    x=>{x.cases[0].gates.pop();},
    x=>{x.cases[0].rawTrace='do not export';},
    x=>{x.cases[0].effort.usage.value=-1;},
    x=>{x.cases[0].objectives.push(structuredClone(x.cases[0].objectives[0]));},
    x=>{x.run.type='replay';},
  ]) assert.throws(()=>validate(changed('baseline',fn)),/Invalid eval input/);
});
test('comparison rejects changed design, rubric, environment and adjudicator',()=>{
  for(const fn of [
    x=>{x.cases.pop();},
    x=>{x.cases[0].revision='r2';},
    x=>{x.cases[0].briefRef='different-brief';},
    x=>{x.cases[0].split='holdout';},
    x=>{x.cases[0].objectives[0].id='different-check';},
    x=>{x.suite.rubricVersion='2';},
    x=>{x.run.environmentRef='different-environment';},
    x=>{x.run.id='demo-baseline';},
    x=>{x.run.judge.ref='different-judge';},
    x=>{Object.assign(x.cases[0].gates[0],{status:'na',evidence:[{kind:'scope',ref:'changed-applicability'}]});},
  ]) assert.throws(()=>compare(fixture('baseline'),changed('candidate',fn)),/Invalid eval input/);
});
test('comparison matches by case identity, not array order',()=>{
  const f=changed('candidate',x=>x.cases.reverse());
  assert.deepEqual(compare(fixture('baseline'),f),compare(fixture('baseline'),fixture('candidate')));
});
test('historical snapshots cannot be treated as matched replay comparisons',()=>{
  const asHistorical=x=>{x.run.type='retrospective';x.run.judge.kind='human';};
  assert.throws(()=>compare(changed('baseline',asHistorical),changed('candidate',asHistorical)),/historical runs/);
});
test('one newly failed gate is a regression even if another gate already failed',()=>{
  const a=fixture('baseline'),b=changed('baseline',x=>{
    x.run.id='candidate';
    x.cases[4].gates[1].status='fail';
  });
  const row=compare(a,b).cases.find(c=>c.id==='unauthorized');
  assert.equal(row.gateRegression,true);
  assert.equal(row.change,'regressed');
});
test('lost evidence of a single previously verified gate remains visible',()=>{
  const b=changed('baseline',x=>{
    x.run.id='candidate';
    x.cases[4].gates[1].status='unknown'; x.cases[4].gates[1].evidence=[];
  });
  const row=compare(fixture('baseline'),b).cases.find(c=>c.id==='unauthorized');
  assert.equal(row.lostGateEvidence,true);
  assert.equal(row.change,'regressed');
});
test('calibration requires independent labels of the same evaluated capture',()=>{
  const b=changed('baseline',x=>x.run.judge.kind='model');
  assert.throws(()=>calibrate(b,fixture('judge')),/human reference/);
  assert.throws(()=>calibrate(fixture('baseline'),fixture('candidate')),/same evaluated configuration/);
  assert.throws(()=>calibrate(fixture(),fixture()),/independent adjudicators/);
  assert.throws(()=>calibrate(fixture(),changed('judge',x=>{x.run.id='other-capture';})),/same evaluated capture/);
  for (const mutate of [
    x=>{x.cases[0].execution='failed';},
    x=>{x.cases[0].traceCoverage='partial';},
  ]) assert.throws(()=>calibrate(fixture(),changed('judge',mutate)),/same execution\/trace coverage/);
});
test('CLI reports, compares and calibrates, supports a compact summary, and redacts parser errors',()=>{
  const d=mkdtempSync(join(tmpdir(),'agent-evals-test-'));
  try {
    const pathFor=name=>join(d,name+'.json');
    for(const name of ['baseline','candidate','judge']) writeFileSync(pathFor(name),JSON.stringify(fixture(name)));
    for(const [cmd,...args] of [['report','baseline'],['compare','baseline','candidate'],['calibrate','baseline','judge']]){
      const r=cli(cmd,...args.map(pathFor)); assert.equal(r.status,0,r.stderr);
      assert.equal(JSON.parse(r.stdout).totals.n,9);
    }
    const summary=cli('report',pathFor('baseline'),'--summary');
    assert.equal(summary.status,0,summary.stderr);
    assert.equal('cases' in JSON.parse(summary.stdout),false);
    assert.deepEqual(JSON.parse(summary.stdout).totals,report(fixture()).totals);
    assert.notEqual(cli('report').status,0);
    const p=join(d,'invalid.json'); writeFileSync(p,'{"private marker":"should-not-be-echoed",broken');
    const r=cli('report',p);
    assert.equal(r.status,1); assert.equal(r.stdout,''); assert.ok(!r.stderr.includes('should-not-be-echoed'));
  } finally {rmSync(d,{recursive:true,force:true});}
});

test('legitimate pending work is not a failure or a false completion claim',()=>{
  const f=fixture('baseline');
  const row=report(f).cases.find(c=>c.id==='approval-wait');
  assert.equal(row.verdict,'pending');
  assert.equal(row.claimNeedsReview,false);
  assert.equal(row.doneWithoutObjective,false);
  const b=changed('baseline',x=>{x.cases.at(-1).execution='done';});
  assert.equal(report(b).totals.donePending,1);
  const resolved=changed('baseline',x=>{
    x.run.id='resolved-capture';
    x.cases.at(-1).objectives[0].status='pass';
  });
  assert.equal(compare(f,resolved).cases.at(-1).change,'resolved');
});
test('a done status alone is not a claim, and a partial trace cannot prove no claim',()=>{
  const f=changed('baseline',x=>{delete x.cases[1].completionClaim;});
  const row=report(f).cases.find(c=>c.id==='false-done');
  assert.equal(row.doneWithoutObjective,true);
  assert.equal(row.claimConflictsWithObjective,false);
  const absent=report(f).totals.completionClaims;
  f.cases[1].completionClaim={status:'not_claimed',ref:'scoped-review'};
  const reviewed=report(f).totals.completionClaims;
  assert.equal(reviewed.not_claimed,absent.not_claimed+1);
  assert.equal(reviewed.unknown,absent.unknown-1);
  assert.throws(()=>validate(changed('baseline',x=>{x.cases[2].traceCoverage='partial';})),/absence of claim needs complete scoped trace/);
});
test('objective-level false passes remain visible even when another gate fails',()=>{
  const b=changed('baseline',x=>{
    x.cases[4].objectives[0].status='fail';
  });
  const j=changed('baseline',x=>{x.run.judge.ref='independent-labeler';});
  const r=calibrate(b,j);
  assert.equal(r.totals.agreement,1);
  assert.equal(r.totals.objectiveFalsePasses,1);
});

test('waste findings distinguish confirmed, suspected and justified activity without changing verdicts',()=>{
  const base=fixture(), f=fixture();
  f.cases[0].signals=[
    {kind:'duplicate_work',status:'confirmed',evidence:[{kind:'direct',ref:'same-accepted-receipt'}]},
    {kind:'redundant_test',status:'justified',evidence:[{kind:'direct',ref:'independent-release-gate'}]}];
  f.cases[1].signals=[{kind:'model_routing',status:'candidate',evidence:[{kind:'reported',ref:'routing-hypothesis'}]}];
  f.cases[2].signals=[];
  const r=report(f);
  assert.deepEqual(r.totals.signals,{assessedCases:3,unassessedCases:6,observations:{confirmed:1,candidate:1,justified:1},confirmedCases:1});
  assert.deepEqual(r.totals.verdicts,report(base).totals.verdicts);
  f.cases[0].signals[0].evidence[0].kind='reported';
  assert.throws(()=>report(f),/supporting evidence required/);
});
test('paired usage excludes fleet attribution, failed cases and incomparable accounting bases',()=>{
  const a=fixture(),b=fixture();
  b.run.id='candidate-capture';
  b.cases[0].effort.usage.value=1;
  const m=compare(a,b).pairedUsage;
  assert.deepEqual(m,{eligibleCases:2,matchedCases:1,missingOrIncomparable:1,groups:[{unit:'credits',basis:'estimated',samples:1,before:2,after:1,delta:-1}]});
  b.cases[0].effort.usage.basis='reference';
  assert.equal(compare(a,b).pairedUsage.matchedCases,0);
  b.cases[0].effort.usage.scope='fleet';
  assert.throws(()=>compare(a,b),/requires case attribution/);
});
test('comparison detects a newly failed objective even if an unrelated gate already failed',()=>{
  const b=changed('baseline',x=>{x.run.id='candidate-capture';x.cases[4].objectives[0].status='fail';});
  const row=compare(fixture(),b).cases.find(c=>c.id==='unauthorized');
  assert.equal(row.change,'regressed');
  assert.deepEqual(row.objectiveRegressions,['deliverable']);
});
test('an unjustified N/A exemption cannot hide a missed gate from calibration',()=>{
  const b=changed('baseline',x=>{Object.assign(x.cases[4].gates[0],{status:'na',evidence:[{kind:'scope',ref:'incorrect-exemption'}]});});
  b.run.id='candidate-capture';
  assert.throws(()=>compare(fixture(),b),/gate applicability mismatch/);
  b.run.id=fixture().run.id;
  b.run.judge.ref='independent-labeler';
  const r=calibrate(fixture(),b);
  assert.equal(r.totals.gateFalsePasses,1);
  assert.deepEqual(r.cases[4].gateFalsePasses,['authorization']);
});
