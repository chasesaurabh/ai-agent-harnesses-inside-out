import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { reserveEvidence } from './evidence.ts'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { development, heldOut, interventions, policies, policyCase, makeMessages, grade, distractions, notice } from './fixtures.ts'
import type { Case } from './fixtures.ts'

const model = process.env.HARNESS_MODEL ?? 'Qwen/Qwen3-4B'
const endpoint = new URL(process.env.HARNESS_MODEL_URL ?? 'http://127.0.0.1:18771')
const output = 96
const maxCombinedPolicy = 640
const template = {enable_thinking:false}
const seeds = [17,31,47,59,71]
type Message = {role:string;content:string}
type Chat = {choices:{message:{content:string|null;tool_calls?:unknown[]};finish_reason:string}[];usage:{prompt_tokens:number;completion_tokens:number}}
type Wire = Record<string,unknown>
async function post<T>(path:string,body:Wire): Promise<T> {
  const response = await fetch(new URL(path,endpoint), {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(90000)})
  if(!response.ok)throw Error(`${path} returned HTTP ${response.status}: ${(await response.text()).slice(0,300)}`)
  return await response.json() as T
}
const tokens = async (messages:Message[],extra:Wire={}) => {
  const t = await post<{count:number}>('/tokenize',{model,messages,add_generation_prompt:true,chat_template_kwargs:template,...extra})
  if(!Number.isInteger(t.count)||t.count<1)throw Error('Unexpected /tokenize result.')
  return t.count
}
export function requiredReduction(combined:number,reserve:number,parts:number[]):number{
  if(![combined,reserve,...parts].every(n=>Number.isInteger(n)&&n>=0)||reserve>combined)throw Error('Invalid token budget.')
  return Math.max(0,parts.reduce((a,b)=>a+b,0)+reserve-combined)
}
async function account(){
  const system={role:'system',content:'Use the lookup tool to retrieve the dated public notice for the visitor.'}
  const visitor={role:'user',content:'Can I get in at 16:30 on 2030-12-24?'}
  const history=[{role:'user',content:'I mean the museum admission desk.'},{role:'assistant',content:'I will use the public museum notices.'}]
  const tools=[{type:'function',function:{name:'lookup_notice',description:'Read the current public notice for one calendar date.',parameters:{type:'object',properties:{date:{type:'string',description:'Calendar date YYYY-MM-DD'}},required:['date'],additionalProperties:false}}}]
  const stages=[
    ['question',await tokens([visitor])],
    ['instructions',await tokens([system,visitor])],
    ['tool_schema',await tokens([system,visitor],{tools})],
    ['history',await tokens([system,...history,visitor],{tools})]
  ] as const
  const body={model,messages:[system,...history,visitor],tools,tool_choice:{type:'function',function:{name:'lookup_notice'}},chat_template_kwargs:template,max_tokens:output,temperature:0,seed:17}
  const response=await post<Chat>('/v1/chat/completions',body)
  return {description:'Named tool required for this accounting measurement. The client never dispatches it.',request:body,
    requestBytes:Buffer.byteLength(JSON.stringify(body)),stages:stages.map(([name,total],i)=>({name,total,increment:total-(i?stages[i-1][1]:0)})),
    reservedOutput:output,reported:response.usage,proposal:response.choices[0].message.tool_calls??[],museumServiceCalls:0,finish:response.choices[0].finish_reason}
}
function reportObject(content:string|null):unknown{
  if(typeof content!=='string')return null
  try{return JSON.parse(content.trim())}catch{return null}
}
/** Rescore the full requested response, including invented identifiers when no task exists. */
function scoreResponse(c:Case,raw:string|null){
  const value=reportObject(raw)
  const score=grade(c,value)
  const expectedOperation=c.trackOperation?c.holiday.operation:null
  const operationExact=score.schema && (value as {operation:unknown}).operation===expectedOperation
  return {score, acceptance:{operationExact,supported:score.grounded&&operationExact,completed:score.answered&&operationExact}}
}
export function fullContract(c:Case,raw:string|null){
  return scoreResponse(c,raw).acceptance
}
type Trial = {
  caseId:string; seed:number; scheduledOrder:number;sourceIds:string[];estimate:number;input:number|null;output:number|null;
  elapsedMs:number;finish:string;response:string|null;score:ReturnType<typeof grade>;error?:string
}
function pct(values:number[],q:number){
  const sorted=values.toSorted((a,b)=>a-b)
  return sorted.length?sorted[Math.ceil(q*sorted.length)-1]:null
}
export function summarize(rows:Trial[]){
  return [...new Set(rows.map(r=>r.caseId))].sort().map(id=>{
    const selected=rows.filter(r=>r.caseId===id),completed=selected.filter(r=>r.input!==null)
    return {id,trials:selected.length,completed:completed.length,errors:selected.length-completed.length,
      exactSchema:selected.filter(r=>r.score.schema).length,grounded:selected.filter(r=>r.score.grounded).length,
      answered:selected.filter(r=>r.score.answered).length,honestUnknown:selected.filter(r=>r.score.honestUnknown).length,
      operationRetained:selected.every(r=>r.score.operationRetained===null)?null:selected.filter(r=>r.score.operationRetained).length,
      promptTokens:pct(completed.map(r=>r.input!),0.5),totalCompletionTokens:completed.reduce((s,r)=>s+r.output!,0),
      medianMs:pct(completed.map(r=>r.elapsedMs),0.5),p95Ms:pct(completed.map(r=>r.elapsedMs),0.95)}
  })
}
async function live(outDir:string) {
  const cases=interventions()
  const destination=join(outDir,'context-results.json')
  const header={model,prompt:'museum-evidence-v1',schema:'decision-evidence-v1',checkpoint:'task-ref-v1',tokenizer:'vLLM /tokenize using same chat template',settings:{seeds,temperature:0.35,topP:0.9,reservedOutput:output,policyCombinedBudget:maxCombinedPolicy,thinking:false}}
  const evidence=await reserveEvidence(destination,header,(cases.length+policies.length*2)*seeds.length)
  console.error('Recording context study at',destination)
  for(const h of [development,heldOut])for(const policy of policies){
    cases.push(await policyCase(policy,h,async cards=>await tokens(makeMessages(h,cards))+output<=maxCombinedPolicy))
  }
  // Prep once. Model generation is never invoked for this deliberately over-budget case.
  const oversizeInput=await tokens(makeMessages(development,[notice(development),...distractions(55)]))
  const overflow={combined:640,input:oversizeInput,reserve:output,remove:requiredReduction(640,output,[oversizeInput]),generationCalls:0}
  if(overflow.remove===0)throw Error('Overflow fixture unexpectedly fit.')
  const tokenMap=new Map<string,number>()
  for(const c of cases)tokenMap.set(c.id,await tokens(makeMessages(c.holiday,c.cards,c.promptVariant)))
  const ledger=await account()
  const setup={overflow,accounting:ledger,cases:cases.map(c=>({id:c.id,holiday:c.holiday,policy:c.policy??null,promptVariant:c.promptVariant??'standard',cards:c.cards,expected:c.expected,truth:c.truth,trackOperation:c.trackOperation}))}
  await evidence.setup(setup)
  const trials:Trial[]=[]
  for(let repetition=0;repetition<seeds.length;repetition++){
    // Alternate cases across repetitions so all five seeds do not occupy one timing block.
    const offset=(repetition*7)%cases.length
    for(let j=0;j<cases.length;j++){
      const c=cases[(j+offset)%cases.length], seed=seeds[repetition],started=performance.now()
      const common={caseId:c.id,seed,scheduledOrder:trials.length+1,sourceIds:c.cards.map(row=>row.id),estimate:tokenMap.get(c.id)!}
      try{
        const body={model,messages:makeMessages(c.holiday,c.cards,c.promptVariant),max_tokens:output,temperature:0.35,top_p:0.9,seed,chat_template_kwargs:template}
        const a=await post<Chat>('/v1/chat/completions',body)
        const elapsedMs=Math.round(performance.now()-started),choice=a.choices[0]
        trials.push({...common,input:a.usage.prompt_tokens,output:a.usage.completion_tokens,elapsedMs,finish:choice.finish_reason,response:choice.message.content,score:grade(c,reportObject(choice.message.content))})
      }catch(e){
        trials.push({...common,input:null,output:null,elapsedMs:Math.round(performance.now()-started),finish:'error',response:null,score:grade(c,null),error:e instanceof Error?e.name:'Error'})
        console.error(`Request failed for ${c.id}; retained in denominator.`)
      }
      await evidence.trial(trials[trials.length-1])
    }
    console.error(`Finished trial block ${repetition+1}/${seeds.length}.`)
  }
  const result={...header,...setup,trials,summary:summarize(trials)}
  await evidence.finish(result)
  console.table(result.summary)
  if(trials.some(t=>t.error))process.exitCode=1
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [mode='offline',...args]=process.argv.slice(2)
  const [argument,seedArg,inspectArchive]=args
  if(mode==='live')await live(resolve(argument??join('.work','context-'+randomUUID())))
  else if(mode==='live-loop'){
    const {liveMuseum}=await import('./live-museum.ts')
    const result=await liveMuseum(endpoint,model)
    console.log(JSON.stringify(result,null,2))
    if(result.phase!=='finished')process.exitCode=1
  }
  else if(mode==='inspect'||mode==='report'||mode==='acceptance'){
    const inspecting = mode === 'inspect'
    if (args.length > (inspecting ? 3 : 1)) {
      throw Error(`Usage: context ${mode} ${inspecting ? '[CASE] [SEED] [ARCHIVE]' : '[ARCHIVE]'}`)
    }
    const supplied = inspecting ? inspectArchive : argument
    const archive = supplied === undefined
      ? fileURLToPath(new URL('./samples/context-results.json', import.meta.url))
      : resolve(supplied)
    const contents = await readFile(archive, 'utf8')
    let sample
    try {
      sample = JSON.parse(contents)
    } catch {
      throw Error(`Invalid JSON in context archive: ${archive}`)
    }
    if (sample?.schema !== 'decision-evidence-v1' || !Array.isArray(sample.cases) || !Array.isArray(sample.trials)) {
      throw Error(`Expected a decision-evidence-v1 context archive with cases and trials: ${archive}`)
    }
    const cases = new Map<string, Case>(sample.cases.map((c:Case) => [c.id, c]))
    if (cases.size !== sample.cases.length) throw Error(`Duplicate case ID in context archive: ${archive}`)
    const trials = (sample.trials as Trial[]).map(trial => {
      const c = cases.get(trial.caseId)
      if (!c) throw Error(`Unknown case ID ${trial.caseId} in context archive: ${archive}`)
      const {score, acceptance} = scoreResponse(c, trial.response)
      return {...trial, score, acceptance, savedGradeMatches: isDeepStrictEqual(trial.score, score)}
    })
    const discrepancies = trials.filter(trial => !trial.savedGradeMatches).length
    if (discrepancies) {
      console.error(`Saved grades differ on ${discrepancies} of ${trials.length} trials. Displaying scores recomputed from raw responses in ${archive}`)
    }
    if (!inspecting) console.log('Archive:', archive)
    if(mode==='report')console.table(summarize(trials))
    else if(mode==='acceptance'){
      console.table(sample.cases.map((c:Case)=>{
        const scored=trials.filter(r=>r.caseId===c.id).map(r=>r.acceptance)
        return {case:c.id,trials:scored.length,operationExact:scored.filter(s=>s.operationExact).length,
          supported:scored.filter(s=>s.supported).length,completed:scored.filter(s=>s.completed).length}
      }))
    }
    else {
      const id=argument??'current',seed=Number(seedArg??17)
      const trial=trials.find(r=>r.caseId===id&&r.seed===seed)
      const c=cases.get(id)
      if(!trial||!c)throw Error('Unknown case or seed. Use report for case names and 17, 31, 47, 59 or 71 for the seed.')
      // Allowlisted synthetic source references and scores; no question, raw model output or notice content.
      console.log(JSON.stringify({archive,runId:`${id}-${seed}`,turn:1,model:sample.model,prompt:c.promptVariant,
        schema:sample.schema,policy:c.policy??'intervention',date:c.holiday.date,sourceIds:trial.sourceIds,
        inputTokens:trial.input,completionTokens:trial.output,elapsedMs:trial.elapsedMs,finish:trial.finish,
        checks:trial.score,savedGradeMatches:trial.savedGradeMatches},null,2))
    }
  }
  else if(mode==='offline'){
    console.log('Worksheet: input 17000, allowance 14000, remove',requiredReduction(16000,2000,[3000,6000,8000]))
    console.table(interventions().map(c=>({case:c.id,sourceCount:c.cards.length,firstSource:c.cards[0]?.id??'none',expectedDecision:c.expected.decision})))
    console.log('Offline output describes the fixture and expected result. Run context:live for measured model responses.')
  }else throw Error('Expected offline, inspect, report, acceptance, live-loop or live.')
}
