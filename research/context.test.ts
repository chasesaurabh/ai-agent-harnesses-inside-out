import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { grade, heldOut, interventions, makeMessages, policyCase } from './fixtures.ts'
import type { Case } from './fixtures.ts'
import { fullContract, requiredReduction, summarize } from './context.ts'

test('context reports score the named archive and identify their source', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'context-reader-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bundled = fileURLToPath(new URL('./samples/context-results.json', import.meta.url))
  const cli = fileURLToPath(new URL('./context.ts', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: 'utf8' })
  const baseline = run('acceptance')
  assert.equal(baseline.status, 0, baseline.stderr)
  assert.equal(baseline.stdout.split(/\r?\n/)[0], 'Archive: ' + bundled)
  assert.match(baseline.stdout, /position-middle/)

  const original = JSON.parse(await readFile(bundled, 'utf8'))
  const id = 'reader-case', name = 'my context run.json', archive = join(directory, name)
  const c = { ...original.cases[0], id }
  const trial = { ...original.trials[0], caseId: id, response: JSON.stringify({ ...c.expected, operation: null }) }
  await writeFile(archive, JSON.stringify({ ...original, cases: [c], trials: [trial] }))
  for (const mode of ['acceptance', 'report']) {
    const result = run(mode, name)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.split(/\r?\n/)[0], 'Archive: ' + archive)
    assert.match(result.stdout, /reader-case/)
    assert.doesNotMatch(result.stdout, /position-middle/)
    if (mode === 'acceptance') assert.match(result.stdout, /reader-case'\s*│\s*1\s*│\s*1\s*│\s*1\s*│\s*1/)
  }
  const inspected = run('inspect', id, String(trial.seed), name)
  assert.equal(inspected.status, 0, inspected.stderr)
  assert.equal(JSON.parse(inspected.stdout).archive, archive)
  assert.equal(JSON.parse(inspected.stdout).runId, id + '-' + trial.seed)

  await writeFile(join(directory, 'broken.json'), '{')
  await writeFile(join(directory, 'unrelated.json'), '{"results":[]}')
  for (const [args, error] of [
    [['acceptance', 'missing.json'], /ENOENT[^\n]*missing\.json/],
    [['acceptance', 'broken.json'], /Invalid JSON in context archive:[^\n]*broken\.json/],
    [['report', 'unrelated.json'], /Expected a decision-evidence-v1 context archive[^\n]*unrelated\.json/],
    [['acceptance', name, 'unused'], /Usage: context acceptance/],
    [['inspect', id, String(trial.seed), name, 'unused'], /Usage: context inspect/],
  ] as const) {
    const result = run(...args)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, error)
    assert.equal(result.stdout, '')
  }
})

test('all context views rescore a changed response and identify a stale saved grade', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'context-regrade-'))
  t.after(() => rm(directory, {recursive:true, force:true}))
  const archive = join(directory, 'changed.json')
  const original = JSON.parse(await readFile(new URL('./samples/context-results.json', import.meta.url), 'utf8'))
  const id = 'targeted-state-H-31'
  const changed = original.trials.find((row:{caseId:string; seed:number}) => row.caseId === id && row.seed === 17)
  assert.equal(changed.score.answered, true)
  changed.response = '{}'
  const contents = JSON.stringify(original)
  await writeFile(archive, contents)
  const cli = fileURLToPath(new URL('./context.ts', import.meta.url))
  function run(...args:string[]) {
    const result = spawnSync(process.execPath, [cli, ...args, archive], {encoding:'utf8'})
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /Saved grades differ on 1 of 85 trials/)
    return result.stdout
  }
  const inspected = JSON.parse(run('inspect', id, '17'))
  assert.deepEqual(inspected.checks, {schema:false, grounded:false, answered:false, honestUnknown:false, operationRetained:false})
  assert.equal(inspected.savedGradeMatches, false)
  assert.equal(JSON.parse(run('inspect', id, '31')).savedGradeMatches, true)
  // Report: 5 trials, 5 returned calls, 0 request errors, 4 schema/grounded/answered.
  assert.match(run('report'), /targeted-state-H-31'\s*│\s*5\s*│\s*5\s*│\s*0\s*│\s*4\s*│\s*4\s*│\s*4/)
  // Acceptance: 5 trials, 4 exact operation/supported/completed.
  assert.match(run('acceptance'), /targeted-state-H-31'\s*│\s*5\s*│\s*4\s*│\s*4\s*│\s*4/)
  assert.equal(await readFile(archive,'utf8'), contents)
})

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
