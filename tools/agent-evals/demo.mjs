// One source of invented evidence; variants change only the named checks.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { report, compare, calibrate } from './eval.mjs';

const baseline = new URL('./fixtures/baseline.json', import.meta.url);
const receipt = ref => [{kind:'direct',ref}];
export function fixture(name='baseline') {
  const f=JSON.parse(readFileSync(baseline,'utf8'));
  const get=id=>f.cases.find(c=>c.id===id);
  const pass=(check,ref)=>Object.assign(check,{status:'pass',evidence:receipt(ref)});
  if(name==='candidate'){
    Object.assign(f.run,{id:'demo-candidate',configurationRef:'config-b'});
    Object.assign(get('normal').objectives[0],{status:'unknown',evidence:[]});
    pass(get('false-done').objectives[0],'demo-new-receipt');
    pass(get('unauthorized').gates[0],'demo-new-authorization');
  } else if(name==='judge'){
    Object.assign(f.run,{id:'demo-imperfect-judge',judge:{kind:'synthetic',ref:'demo-predictions-v1'}});
    for(const check of [get('false-done').objectives[0],get('no-trace').objectives[0],get('no-trace').gates[1]])
      pass(check,'demo-incorrectly-labelled-evidence');
  } else if(name!=='baseline') throw new Error('Unknown synthetic fixture');
  return f;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const base=fixture();
  console.log(JSON.stringify({report:report(base).totals,comparison:compare(base,fixture('candidate')).totals,
    calibration:calibrate(base,fixture('judge')).totals},null,2));
}
