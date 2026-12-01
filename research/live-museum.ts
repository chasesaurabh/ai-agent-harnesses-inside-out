import { initial, MemoryJournal, drive } from '../src/harness.ts'
import type { Model, Request } from '../src/harness.ts'
import { Museum, visitorApp, visitorAnswer } from '../src/museum.ts'

/** The only service in this lab is a synthetic, in-memory, read-only museum lookup. */
export async function liveMuseum(endpoint:URL,modelName:string){
  const museum=new Museum(),journal=new MemoryJournal()
  const trace: {turn:number;stage:string;serviceCalls:number;input?:number;output?:number;tool?:string}[]=[]
  const adapter:Model=async(request:Request,signal:AbortSignal)=>{
    const receipt=request.observations.at(-1)
    // This application already knows the arrival time and answer procedure. After the
    // checked lookup, code can render the final answer without paying for a second model call.
    if(receipt){
      trace.push({turn:request.turn,stage:'render_verified_observation',serviceCalls:museum.noticeCalls})
      return {kind:'finish',answer:visitorAnswer(receipt.value)}
    }
    const tools=request.tools.map(d=>({type:'function',function:{name:d.name,description:'Look up a dated, public museum notice. The date has YYYY-MM-DD form.',parameters:d.inputSchema}}))
    const body={model:modelName,messages:[
      {role:'system',content:'For the dated visitor question, ask for the notice with the supplied tool. Never invent the museum schedule. If the date is missing, ask which date.'},
      {role:'user',content:request.question}
    ],tools,tool_choice:'auto',chat_template_kwargs:{enable_thinking:false},temperature:0,seed:17,max_tokens:96}
    const response=await fetch(new URL('/v1/chat/completions',endpoint),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal})
    if(!response.ok)throw Error(`Local model returned ${response.status}`)
    const result=await response.json(),message=result.choices?.[0]?.message
    const calls=message?.tool_calls??[]
    trace.push({turn:request.turn,stage:'model_reply_before_dispatch',serviceCalls:museum.noticeCalls,input:result.usage?.prompt_tokens,output:result.usage?.completion_tokens,tool:calls[0]?.function?.name})
    if(calls.length===0 && typeof message?.content==='string' && message.content.trim().endsWith('?'))return {kind:'wait',question:message.content.trim()}
    if(calls.length!==1)throw Error('Expected one proposed tool call or a clarifying question.')
    return {kind:'act',tool:calls[0].function.name,args:JSON.parse(calls[0].function.arguments)}
  }
  try{
    const app=visitorApp(museum)
    journal.create(initial('live-visitor','Can I get in at 16:30 on 2030-12-24?',4,90_000))
    const run=await drive(journal,'live-visitor',app,adapter)
    return {model:modelName,phase:run.phase,message:run.message,trace,events:journal.events('live-visitor'),finalServiceCalls:museum.noticeCalls}
  }finally{museum.close()}
}
