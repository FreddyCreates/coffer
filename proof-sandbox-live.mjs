// Step 6 production proof — Coffer Sandbox/Live pair, against live.
// Keys used only in-process, never printed. Ids/counts printed.
const BASE = 'https://coffer.pocketnova.app';
let step = 0, fails = [];
function ok(cond, label, extra='') { step++; if(!cond){ console.log(`FAIL ${step}. ${label} ${extra}`); fails.push(label);} else console.log(`ok ${step}. ${label}`); }
async function j(method, path, {bearer, body}={}) {
  const res = await fetch(BASE+path, {method, headers:{...(bearer?{authorization:`Bearer ${bearer}`}:{}), ...(body?{'content-type':'application/json'}:{})}, ...(body?{body:JSON.stringify(body)}:{})});
  let v=null; try{v=await res.json()}catch{}
  return {status:res.status, value:v};
}
const sleep = ms=>new Promise(r=>setTimeout(r,ms));

// dashboard cold load already checked externally; re-check here
const dash = await fetch(BASE+'/dashboard'); const dt = await dash.text();
ok(dash.status===200 && dt.includes('Sandbox'), 'dashboard cold-load 200 + sandbox UI', `got ${dash.status}`);

// unauthenticated
const unauth = await j('GET','/v1/sandbox/services');
ok(unauth.status===401, 'unauthenticated /v1/sandbox/services -> 401', `got ${unauth.status}`);

// fresh signup
const su = await j('POST','/v1/signup',{body:{name:`sandbox proof ${new Date().toISOString()}`}});
ok(su.status===201, 'fresh signup 201', `got ${su.status}`);
const master = su.value?.api_key; const acct = su.value?.account_id;
console.log(`    account: ${acct}`);

// mint test + live pair
const kt = await j('POST','/v1/api-keys',{bearer:master, body:{name:'proof test secret', kind:'secret', mode:'test'}});
ok(kt.status===201 && kt.value?.api_key?.startsWith('sk_test_'), 'mint sk_test_ key', `got ${kt.status}`);
const kl = await j('POST','/v1/api-keys',{bearer:master, body:{name:'proof live secret', kind:'secret', mode:'live'}});
ok(kl.status===201 && kl.value?.api_key?.startsWith('sk_live_'), 'mint sk_live_ key', `got ${kl.status}`);
const kp = await j('POST','/v1/api-keys',{bearer:master, body:{name:'proof publishable test', kind:'publishable', mode:'test'}});
ok(kp.status===201 && kp.value?.api_key?.startsWith('pk_test_'), 'mint pk_test_ key', `got ${kp.status}`);
const testKey = kt.value.api_key, liveKey = kl.value.api_key;

// test key refused on live route
const refuse = await j('GET','/v1/wallets',{bearer:testKey});
ok(refuse.status===403, 'test key on live route /v1/wallets -> 403', `got ${refuse.status} ${JSON.stringify(refuse.value)?.slice(0,120)}`);
// live key works on live route (list wallets 200)
const liveOk = await j('GET','/v1/wallets',{bearer:liveKey});
ok(liveOk.status===200, 'live key on live route -> 200', `got ${liveOk.status}`);
// catalog
const cat = await j('GET','/v1/sandbox/services',{bearer:testKey});
ok(cat.status===200 && Array.isArray(cat.value?.services), 'catalog via test key 200', `got ${cat.status}`);
const services = cat.value?.services||[];
console.log(`    catalog services: ${services.length}`);
ok(services.length===24, 'catalog lists 24 services', `got ${services.length}`);

// create 2 sandboxes
const sb1 = await j('POST','/v1/sandbox/sandboxes',{bearer:master, body:{name:'Proof Sandbox Alpha'}});
ok(sb1.status===201, 'create sandbox 1', `got ${sb1.status} ${JSON.stringify(sb1.value)?.slice(0,160)}`);
const sb2 = await j('POST','/v1/sandbox/sandboxes',{bearer:master, body:{name:'Proof Sandbox Beta'}});
ok(sb2.status===201, 'create sandbox 2', `got ${sb2.status}`);
const sb1id = sb1.value?.sandbox?.id || sb1.value?.id; const sb2id = sb2.value?.sandbox?.id || sb2.value?.id;
console.log(`    sandboxes: ${sb1id}, ${sb2id}`);
ok(!!sb1id && !!sb2id && sb1id!==sb2id, 'two distinct sandbox ids');
const list = await j('GET','/v1/sandbox/sandboxes',{bearer:master});
ok(list.status===200 && (list.value?.sandboxes?.length>=2), 'sandbox list read-back >=2', `got ${list.value?.sandboxes?.length}`);

// one batteried+archived instance per family
const perFamily = [
  ['Financial','ledger'],
  ['Money Movement','corridor'],
  ['Execution','policy'],
  ['Trading','quote'],
  ['Verification & Proof','books-proof'],
];
let batteryRuns=[];
for (const [fam, svc] of perFamily) {
  const inst = await j('POST',`/v1/sandbox/sandboxes/${sb1id}/instances`,{bearer:master, body:{service:svc, name:`proof ${svc}`, seed:'pristine', spec:{family:fam}}});
  ok(inst.status===201, `${fam}: instance ${svc} created`, `got ${inst.status} ${JSON.stringify(inst.value)?.slice(0,160)}`);
  const iid = inst.value?.instance?.id || inst.value?.id;
  if(!iid) continue;
  const bat = await j('POST',`/v1/sandbox/sandboxes/${sb1id}/instances/${iid}/battery`,{bearer:master, body:{}});
  ok(bat.status===200||bat.status===202, `${fam}: battery started for ${svc}`, `got ${bat.status} ${JSON.stringify(bat.value)?.slice(0,200)}`);
  // poll read-back
  let final=null;
  for(let i=0;i<20;i++){ await sleep(3000); const rb = await j('GET',`/v1/sandbox/sandboxes/${sb1id}/instances`,{bearer:master}); const row=(rb.value?.instances||[]).find(x=>x.id===iid); if(row){ final=row; if(row.status!=='battery_running') break; } }
  console.log(`    ${svc} final: ${JSON.stringify(final)?.slice(0,300)}`);
  ok(!!final && final.status!=='battery_running' && final.status!=='created', `${fam}: battery read-back settled (${final?.status})`);
  batteryRuns.push({family:fam, service:svc, instance:iid, status:final?.status, runId:final?.run_id||final?.runId||final?.battery?.run_id||null});
  const arc = await j('POST',`/v1/sandbox/sandboxes/${sb1id}/instances/${iid}/archive`,{bearer:master, body:{}});
  ok(arc.status===200, `${fam}: instance archived`, `got ${arc.status}`);
}

// isolation: instance created in sb1 must not appear in sb2
const sb2inst = await j('GET',`/v1/sandbox/sandboxes/${sb2id}/instances`,{bearer:master});
ok(sb2inst.status===200 && (sb2inst.value?.instances?.length===0), 'cross-sandbox isolation: sandbox Beta has 0 instances', `got ${sb2inst.value?.instances?.length}`);
// cross-account isolation: second account cannot see first account's sandbox
const su2 = await j('POST','/v1/signup',{body:{name:`isolation proof ${new Date().toISOString()}`}});
const otherKey = su2.value?.api_key;
const cross = await j('GET',`/v1/sandbox/sandboxes/${sb1id}/instances`,{bearer:otherKey});
ok(cross.status===404||cross.status===403, 'cross-account isolation: other account refused sandbox Alpha', `got ${cross.status}`);
// no-live-counterpart refusal
const bad = await j('POST',`/v1/sandbox/sandboxes/${sb1id}/instances`,{bearer:master, body:{service:'webhook', name:'should refuse'}});
ok(bad.status===422, 'webhook (no live counterpart) instance refused 422', `got ${bad.status}`);

console.log(`BATTERY_RUNS ${JSON.stringify(batteryRuns)}`);
console.log(fails.length? `PROOF FAILED ${fails.length}: ${fails.join('; ')}` : `PROOF-SANDBOX-LIVE COMPLETE — ${step}/${step} passed`);
process.exit(fails.length?1:0);
