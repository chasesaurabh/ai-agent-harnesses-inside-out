import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { grade, heldOut, interventions, makeMessages, policyCase } from './fixtures.ts'
import type { Case } from './fixtures.ts'
import { fullContract, requiredReduction, summarize } from './context.ts'

test('reserve output before comparing the assembled input with the combined limit',()=>{
  assert.equal(requiredReduction(16000,2000,[3000,6000,8000]),3000)
  assert.equal(requiredReduction(16000,2000,[14000]),0)
  assert.throws(()=>requiredReduction(0,1,[]))
})
test('moving a record changes its position, with all record bytes and distractor order preserved',()=>{
  const selected=interventions().filter(c=>c.id.startsWith('position'))
  assert.deepEqual(selected.map(c=>c.cards.findIndex(r=>r.id==='H-24')),[0,15,30])
  for(const c of selected){
    assert.deepEqual(c.cards.filter(r=>r.id!=='H-24'),selected[0].cards.filter(r=>r.id!=='H-24'))
    assert.deepEqual(c.cards.find(r=>r.id==='H-24'),selected[0].cards.find(r=>r.id==='H-24'))
  }
})
test('time-rule fault changes only the instruction; the scored records and correct answer stay fixed',()=>{
  const rows=interventions()
  const baseline=rows.find(c=>c.id==='current')!,fault=rows.find(c=>c.id==='present-prompt-regression')!
  const a=makeMessages(baseline.holiday,baseline.cards),b=makeMessages(fault.holiday,fault.cards,fault.promptVariant)
  assert.deepEqual(a[1],b[1])
  assert.notEqual(a[0].content,b[0].content)
  assert.deepEqual(baseline.expected,fault.expected)
})
test('score requires correct decision, exact evidence, and supported time',()=>{
  const c=interventions()[0]
  const good={...c.expected,operation:null}
  assert.equal(grade(c,good).answered,true)
  assert.equal(grade(c,{...good,source:'REG'}).answered,false)
  assert.equal(grade(c,{...good,last:'17:00'}).answered,false)
  assert.equal(grade(c,{...good,extra:42}).schema,false)
  assert.equal(grade(c,{...good,decision:['no']}).schema,false)
  assert.equal(grade(c,[]).schema,false)
})
test('the whole contract rejects a correct admission with an invented operation and preserves abstention',()=>{
  const current=interventions()[0],missing=interventions()[1]
  assert.deepEqual(fullContract(current,JSON.stringify({...current.expected,operation:'made-up'})),{operationExact:false,supported:false,completed:false})
  assert.deepEqual(fullContract(missing,JSON.stringify({...missing.expected,operation:null})),{operationExact:true,supported:true,completed:false})
  assert.deepEqual(fullContract(current,null),{operationExact:false,supported:false,completed:false})
})
test('carry the reference through serialization, without inferring authority to act',async()=>{
  const copy=JSON.parse(JSON.stringify(heldOut))
  const fit=async(rows:unknown[])=>rows.length<=3
  const recent=await policyCase('recent-tail',copy,fit)
  const summary=await policyCase('linked-summary',copy,fit)
  const targeted=await policyCase('targeted-state',copy,fit)
  assert.equal(recent.cards.length,3)
  assert.equal(recent.cards.some(r=>r.id===heldOut.task),false)
  assert.equal(summary.expected.decision,'unknown')
  const unknown={decision:'unknown',source:null,last:null,operation:heldOut.operation}
  assert.deepEqual(grade(summary,unknown),{schema:true,grounded:true,answered:false,honestUnknown:true,operationRetained:true})
  const restored=JSON.parse(JSON.stringify(targeted)) as Case
  assert.deepEqual(makeMessages(restored.holiday,restored.cards),makeMessages(targeted.holiday,targeted.cards))
  assert.equal(restored.expected.decision,'yes')
  assert.equal(grade(targeted,{...targeted.expected,operation:null}).operationRetained,false)
})
test('recompute every published grade, denominator and summary from the recorded output',async()=>{
  const study=JSON.parse(await readFile(new URL('./samples/context-results.json',import.meta.url),'utf8'))
  assert.equal(study.cases.length,17)
  assert.equal(study.settings.seeds.length,5)
  assert.equal(study.trials.length,study.cases.length*study.settings.seeds.length)
  const rows=new Map<string,Case>(study.cases.map((c:Case)=>[c.id,c]))
  const ids=new Set()
  for(const t of study.trials){
    const c=rows.get(t.caseId)
    assert.ok(c)
    assert.ok(study.settings.seeds.includes(t.seed))
    const key=`${t.caseId}:${t.seed}`
    assert.equal(ids.has(key),false)
    ids.add(key)
    let answer=null
    try{answer=JSON.parse(t.response)}catch{/* Unparseable model output is a scored failure. */}
    assert.deepEqual(grade(c,answer),t.score)
    if(t.input!==null)assert.equal(t.estimate,t.input)
    if(c.policy && t.input!==null)assert.ok(t.input+study.settings.reservedOutput<=study.settings.policyCombinedBudget)
  }
  assert.deepEqual(summarize(study.trials),study.summary)
  assert.equal(study.overflow.generationCalls,0)
  assert.ok(study.overflow.remove>0)
})
