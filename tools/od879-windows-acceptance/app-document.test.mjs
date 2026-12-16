import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { waitForAppDocument } from './app-document.mjs';

const ready = {location:{protocol:'opendirector:',hostname:'app'},document:{readyState:'complete'}};
const uncommitted = {location:{protocol:'about:',hostname:''},document:{readyState:'loading'}};
const store = {length:0};
const host = {ok:true,status:200,json:async()=>({projects:[]})};
const denied = Object.assign(new Error('Access is denied for this document'),{name:'SecurityError'});
const run=(expression,globals)=>{
  const context=vm.createContext(vm.constants.DONT_CONTEXTIFY);
  context.AbortSignal=AbortSignal;
  Object.defineProperties(context,Object.getOwnPropertyDescriptors(globals));
  return vm.runInContext(expression,context);
};
function clock() {
  let t=0;
  return {timeoutMs:540,now:()=>t,delay:async ms=>{t+=ms;}};
}

test('previous immediate preference write reproduces the reported exception',()=>{
  const sandbox={...uncommitted,get localStorage(){throw denied;}};
  // A getter on the global proxy keeps the denial visible to the evaluated script.
  assert.throws(()=>run("localStorage.setItem('opendirector.locale.v1','en-US')",sandbox), {name:'SecurityError'});
});

test('does not touch storage on an uncommitted page and later observes ready Host',async()=>{
  let n=0, touched=0;
  const pending={...uncommitted};
  Object.defineProperty(pending,'localStorage',{get(){touched++;throw denied;}});
  const logs=[];
  const result=await waitForAppDocument(expr=>++n===1
    ?run(expr,pending):run(expr,{...ready,localStorage:store,fetch:async()=>host}),
    {...clock(),log:x=>logs.push(x)});
  assert.equal(touched,0);
  assert.equal(result.state,'ready');
  assert.match(logs[0],/document-not-committed/);
});

test('retries replaced context and temporary storage denial', async()=>{
  let n=0;
  const sandbox={...ready,get localStorage(){throw denied;}};
  const result=await waitForAppDocument(expr=>{
    if(++n===1)throw Error('Execution context was destroyed.');
    if(n===2)return run(expr,sandbox);
    return run(expr,{...ready,localStorage:store,fetch:async()=>host});
  },clock());
  assert.equal(result.state,'ready');assert.equal(n,3);
});

test('never reports readiness for permanent denied storage or dead Host',async()=>{
  const sandbox={...ready,get localStorage(){throw denied;}};
  await assert.rejects(waitForAppDocument(e=>run(e,sandbox),clock()),/storage-unavailable.*SecurityError/);
  await assert.rejects(waitForAppDocument(e=>run(e,{...ready,localStorage:store,fetch:async()=>{throw TypeError('Failed to fetch');}}),clock()),/host-unavailable.*TypeError/);
});


test('does not navigate while initial document is still interactive, even with a live Host', async()=>{
  let n=0, fetched=0;
  const result=await waitForAppDocument(expr=>run(expr,{
    ...ready,document:{readyState:++n===1?'interactive':'complete'},
    localStorage:store,fetch:async()=>{fetched++;return host;},
  }),clock());
  assert.equal(result.ready,'complete');assert.equal(n,2);assert.equal(fetched,1);
});

