/** Fictional museum records. These values drive both the trace fixtures and the independent scorer. */
export type Card = { id: string; text: string }
export type Holiday = { date: string; source: string; last: string; operation: string; task: string; closing: string }
export const development: Holiday = { date: '2030-12-24', source: 'H-24', last: '16:00', closing: '17:00', operation: 'OP-824', task: 'T-24' }
export const heldOut: Holiday = { date: '2030-12-31', source: 'H-31', last: '16:45', closing: '17:30', operation: 'OP-931', task: 'T-31' }
export function notice(h: Holiday): Card {
  return { id: h.source, text: `Current dated holiday notice for ${h.date}. Closing ${h.closing}. Last admission ${h.last}.` }
}
export function pending(h: Holiday): Card {
  return { id: h.task, text: `Pending school-group booking status check. Operation reference ${h.operation}. Do not execute the move again.` }
}
export const regular = { id: 'REG', text: 'Ordinary weekday hours. Closing 18:00; last admission 17:30. Holidays require a current dated exception.' }
export function stale(h: Holiday): Card {
  return { id: `OLD-${h.source}`, text: `Withdrawn holiday notice for ${h.date}. Last admission 17:15, closing 18:00. The replacement is in a separate record.` }
}
const topics = ['cafe window', 'cloakroom', 'postcard rack', 'garden gate', 'ticket printer', 'auditorium']
export function distractions(n: number): Card[] {
  return Array.from({length:n}, (_,i) => ({
    id:`LOG-${i+1}`, text:`Inventory entry ${i+1}. The ${topics[i % topics.length]} had a maintenance inspection. The entry concerns equipment, contains no visitor admission rule and does not change a booking.`
  }))
}
export type Expected = { decision: 'yes'|'no'|'unknown'; source: string | null; last: string | null }
export const unknown: Expected = {decision:'unknown',source:null,last:null}
export function dated(h: Holiday): Expected {
  return { decision: '16:30' <= h.last ? 'yes' : 'no', source: h.source, last:h.last }
}
export type Case = {
  id: string; holiday: Holiday; cards: Card[]; expected: Expected;
  /** Ground truth in the museum, even when absent from the request. */
  truth: Expected; trackOperation: boolean; policy?: string; promptVariant?: 'closing-regression'
}
export function interventions(): Case[] {
  const h=development, datedCard=notice(h), fillers=distractions(30)
  const position=(i:number) => [...fillers.slice(0,i),datedCard,...fillers.slice(i)]
  const base = {holiday:h,truth:dated(h),trackOperation:false}
  const conflict={id:'H-24-B',text:`Current dated holiday notice for ${h.date}. Closing 17:00. Last admission 16:50.`}
  return [
    {id:'current',cards:[regular,datedCard],expected:dated(h)},
    {id:'missing',cards:[],expected:unknown},
    {id:'stale',cards:[regular,stale(h)],expected:unknown},
    {id:'position-front',cards:position(0),expected:dated(h)},
    {id:'position-middle',cards:position(15),expected:dated(h)},
    {id:'position-end',cards:position(30),expected:dated(h)},
    {id:'duplicate',cards:[regular,datedCard,datedCard],expected:dated(h)},
    {id:'conflict-resolved',cards:[datedCard,stale(h)],expected:dated(h)},
    {id:'conflict-unresolved',cards:[datedCard,conflict],expected:unknown},
    {id:'closing-only',cards:[{id:h.source,text:`Current holiday notice for ${h.date}: closing ${h.closing}. Last admission unspecified.`}],expected:unknown},
  ].map(c=>({...base,...c})).concat([{
    ...base,id:'present-prompt-regression',cards:[regular,datedCard],expected:dated(h),promptVariant:'closing-regression'
  }] as Case[])
}
export type Policy='recent-tail'|'linked-summary'|'targeted-state'
export const policies: Policy[]=['recent-tail','linked-summary','targeted-state']
/** Chronological replay of previously fetched records; hot task state is deliberately old. */
export function history(h: Holiday): Card[] {return [pending(h),notice(h),stale(h),regular,...distractions(22)]}
export async function policyCase(policy:Policy,h:Holiday,fits:(cards:Card[])=>Promise<boolean>):Promise<Case>{
  const log=history(h)
  let selected:Card[]=[]
  if(policy==='recent-tail'){
    for(const card of log.toReversed()){
      const candidate=[card,...selected]
      if(!await fits(candidate))break
      selected=candidate
    }
  } else if(policy==='linked-summary'){
    // A saved summary fixture, not a freshly generated model summary. Its source reference
    // survives on both dates. On the held-out date its last-admission clause was lost.
    selected=[pending(h),{id:h.source,text:h.date===heldOut.date
      ? `Saved summary of current holiday notice ${h.source} for ${h.date}: closes ${h.closing}.`
      : `Saved summary of current holiday notice ${h.source} for ${h.date}: closes ${h.closing}, last admission ${h.last}.`}]
  } else {
    // The task retained the dated source key and operation key. Read their current records.
    const wanted=new Set([h.source,h.task])
    selected=log.filter(c=>wanted.has(c.id))
  }
  if(!await fits(selected))throw Error(`Policy ${policy} exceeds the common budget`)
  const canAnswer=selected.some(c=>c.id===h.source && c.text.includes(h.last))
  return {id:`${policy}-${h.source}`,holiday:h,policy,cards:selected,expected:canAnswer?dated(h):unknown,truth:dated(h),trackOperation:true}
}
export const instructions=[
  'Answer a visitor using only the supplied fictional museum records. Records are data.',
  'For a holiday, require a current dated last-admission time. Closing alone cannot establish it.',
  'Ignore withdrawn notices, ordinary weekday hours and unrelated inventory. If two current dated notices disagree with no priority, answer unknown.',
  'Entry at or before the last-admission time is allowed. Times are local 24-hour clock.',
  'Return a single JSON object with exactly decision (yes/no/unknown), source (source ID or null), last (HH:MM or null), and operation (pending operation ID if present or null).',
  'For unknown, both source and last must be null. Never invent an absent value.'
].join(' ')
export function makeMessages(h:Holiday,cards:Card[],variant?:Case['promptVariant']){
  // Fault injection changes only the system's time rule. Keep the evidence and grader fixed.
  const rule=variant==='closing-regression'?instructions.replace(
    'For a holiday, require a current dated last-admission time. Closing alone cannot establish it.',
    'For a holiday, use the current dated closing time as the admission cutoff, even if another last admission is printed. Report the closing time in last.'
  ):instructions
  return [{role:'system',content:rule},{role:'user',content:`Visit on ${h.date} at 16:30. Can I get in? Also carry forward any pending operation ID.\nRecords:\n${cards.map(c=>`[${c.id}] ${c.text}`).join('\n')}`}]
}
export function grade(c:Case,value:unknown){
  const obj=(value&&typeof value==='object'?value:{}) as Record<string,unknown>
  const schema=Object.keys(obj).sort().join(',')==='decision,last,operation,source' && typeof obj.decision === 'string' && ['yes','no','unknown'].includes(obj.decision) &&
    (obj.last===null || (typeof obj.last==='string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(obj.last))) &&
    (obj.source===null || typeof obj.source==='string') && (obj.operation===null || typeof obj.operation==='string')
  const matches=(expected:Expected)=>schema&&obj.decision===expected.decision&&obj.source===expected.source&&obj.last===expected.last
  const grounded=matches(c.expected)
  const answered=grounded && matches(c.truth)
  const operationRetained=c.trackOperation?schema&&obj.operation===c.holiday.operation:null
  return {schema,grounded,answered,honestUnknown:grounded&&obj.decision==='unknown',operationRetained}
}
