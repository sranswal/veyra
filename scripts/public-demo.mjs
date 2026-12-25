// One disposable sandbox per browser. No production data, OAuth or shared admin account.
import { createServer, request } from "node:http";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { main } from "./sim-06.mjs";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { createMemoryBudgetLedger } from "../services/gateway/dist/accounting.js";
import { systemClock } from "../services/gateway/dist/clock.js";
import { createMemoryEvalTeamProvisioner } from "../services/gateway/dist/evalTeams.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";
import { createOpenAiCompatibleAdapter, createGroqAdapter } from "../packages/provider-adapters/dist/index.js";

const env = process.env;
const live = env.VEYRA_LIVE_INFERENCE === "true";
const models = live ? [env.GROQ_MODEL, env.GEMINI_MODEL] : ["groq-sim","gemini-sim"];
if (live && (!env.GROQ_API_KEY || !env.GEMINI_API_KEY || !models.every(Boolean))) {
  throw new Error("Live mode requires both free-tier models and credentials");
}
const providers = ["groq","gemini"];
const mock = createServer(async (req,res) => {
  try {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const fn = body.tools?.[0]?.function;
    const tool = fn && body.tool_choice !== "none";
    const message = tool ? {role:"assistant",content:null,tool_calls:[{
      id:"call_demo",type:"function",function:{name:fn.name,arguments:"{}"},
    }]} : {role:"assistant",content:"Veyra simulation. The gateway processed this request using a local test provider."};
    const base = {id:"chatcmpl-"+randomBytes(8).toString("hex"),model:body.model,created:Math.floor(Date.now()/1000)};
    const finish_reason = tool ? "tool_calls" : "stop";
    const usage = {prompt_tokens:30,completion_tokens:20,total_tokens:50};
    if (body.stream) {
      if (tool) message.tool_calls[0].index = 0;
      res.writeHead(200,{"content-type":"text/event-stream"});
      for (const chunk of [{choices:[{index:0,delta:message,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason}],usage}]) {
        res.write("data: "+JSON.stringify({...base,object:"chat.completion.chunk",...chunk})+"\n\n");
      }
      res.end("data: [DONE]\n\n");
    } else {
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify({...base,object:"chat.completion",choices:[{index:0,message,finish_reason}],usage}));
    }
  } catch { res.writeHead(400).end(); }
});
if (!live) await new Promise(resolve=>mock.listen(0,"127.0.0.1",resolve));
const adapters = live ? {
  groq:createGroqAdapter({apiKey:env.GROQ_API_KEY}),
  gemini:createOpenAiCompatibleAdapter("gemini",{apiKey:env.GEMINI_API_KEY,baseUrl:"https://generativelanguage.googleapis.com/v1beta/openai"}),
} : Object.fromEntries(providers.map(p=>[p,createOpenAiCompatibleAdapter(p,{
  apiKey:"demo",baseUrl:"http://127.0.0.1:"+mock.address().port+"/v1",
})]));
const allowedModels = providers.map((provider,i)=>({provider,model:models[i]}));
const identities = new Map();
const digest = key => createHash("sha256").update(key).digest("hex");
const gateway = buildGatewayServer({
  evalEnabled:env.TOMATO_EVAL_ENABLED==="true",
  evalTeamProvisioner:createMemoryEvalTeamProvisioner({
    clock:systemClock,pepper:randomBytes(32).toString("hex"),allowedModels,
    registerIdentity:(key,identity)=>identities.set(digest(key),identity),
  }),
  authenticator:{authenticate:async key=>identities.get(digest(key))??null},
  adapters,
  budgetLedger:createMemoryBudgetLedger(systemClock,allowedModels.map(m=>({
    ...m,id:m.model,fxRevision:live?"free-tier":"simulation",
    promptMicroInrPer1k:live?0:2000,completionMicroInrPer1k:live?0:4000,
  }))),
  traceBuffer:new NonBlockingTraceBuffer({capacity:128,publisher:{publish:async()=>{}}}),
});
await gateway.listen({host:"127.0.0.1",port:0});
const api="http://127.0.0.1:"+gateway.server.address().port;
const sessions=new Map();
let minute=0,requests=0,teams=0;
setInterval(()=>{
  for(const [id,s] of sessions) if(Date.now()-s.last>900000){
    sessions.delete(id);
    if(s.ready) void s.ready.then(d=>d.close()).catch(()=>{});
  }
  for(const [id,k] of identities) if(Date.parse(k.expiresAtIso)<Date.now()) identities.delete(id);
},30000).unref();
const root=new URL("../apps/admin/dist-live/",import.meta.url);
const html=readFileSync(new URL("index.html",root));
const server=createServer(async(req,res)=>{
  res.setHeader("cache-control","no-store");
  res.setHeader("x-content-type-options","nosniff");
  res.setHeader("x-frame-options","DENY");
  const fail=code=>res.writeHead(code).end();
  try{
    const url=new URL(req.url,"http://localhost");
    const path=url.pathname;
    if(path==="/healthz"){
      res.setHeader("content-type","application/json");
      return res.end(JSON.stringify({status:"ok",inference:live?"live":"simulation",console:"simulation"}));
    }
    if(path.startsWith("/assets/")){
      if(!/^\/assets\/[\w.-]+\.(css|js)$/.test(path)) return fail(404);
      res.setHeader("content-type",path.endsWith(".css")?"text/css":"text/javascript");
      return res.end(readFileSync(new URL(path.slice(1),root)));
    }
    if(path==="/")return res.writeHead(302,{location:"/sandbox"}).end();
    const external=["/api/eval/team","/api/eval/providers","/v1/chat/completions"].includes(path);
    const agent=path.startsWith("/sandbox/api/");
    const headers={};
    if(req.headers["content-type"]) headers["content-type"]=req.headers["content-type"];
    let target=api;
    if(!external && !agent && !path.startsWith("/api/")){
      if(req.method!=="GET" && req.method!=="HEAD") return fail(404);
      res.setHeader("content-type","text/html; charset=utf-8");
      if(!/\bveyra_demo=[a-f0-9]{48}\b/.test(req.headers.cookie??"")){
        const id=randomBytes(24).toString("hex");
        if(sessions.size>=24)return fail(503);
        sessions.set(id,{last:Date.now(),count:0,ready:null});
        res.setHeader("set-cookie","veyra_demo="+id+"; HttpOnly; SameSite=Lax; Path=/"+(env.RENDER?"; Secure":""));
      }
      return res.end(html);
    }
    if(minute!==Math.floor(Date.now()/60000)){minute=Math.floor(Date.now()/60000);requests=teams=0;}
    if(external){
      res.setHeader("x-veyra-inference",live?"live":"simulation");
      if(path==="/api/eval/team" && (++teams>40||identities.size>=1000))return fail(429);
      if(path==="/v1/chat/completions" && ++requests>(live?20:180))return fail(429);
      for(const name of ["authorization","x-tomato-chaos"])if(req.headers[name])headers[name]=req.headers[name];
    }else{
      if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host)return fail(403);
      const cookie=req.headers.cookie??"";
      const id=cookie.match(/(?:^|; *)veyra_demo=([a-f0-9]{48})\b/)?.[1];
      const s=sessions.get(id);
      if(!s){
        res.setHeader("set-cookie","veyra_demo=; Max-Age=0; HttpOnly; Path=/");
        return fail(401);
      }
      s.last=Date.now();
      if(req.method!=="GET" && ++s.count>150)return fail(429);
      s.ready??=main(true);
      const d=await s.ready;
      target=agent?d.agentUrl:d.cpUrl;
      headers.cookie=agent||cookie.includes("veyra_session=")?cookie:d.cookie;
      if(req.method!=="GET")headers.origin=target;
    }
    const chunks=[];
    let size=0;
    for await(const c of req){size+=c.length;if(size>65536)return fail(413);chunks.push(c);}
    const upstream=request(target+path+url.search,{method:req.method,headers},r=>{
      for(const [key,value] of Object.entries(r.headers)){
        if(["content-type","set-cookie","retry-after","x-request-id","x-veyra-cache"].includes(key))res.setHeader(key,value);
      }
      res.writeHead(r.statusCode);
      r.on("error",()=>res.destroy());
      r.pipe(res);
    });
    res.on("close",()=>upstream.destroy());
    upstream.on("error",()=>{if(!res.headersSent)fail(502);else res.destroy();});
    upstream.end(Buffer.concat(chunks));
  }catch{if(!res.headersSent)fail(500);else res.destroy();}
});
server.listen(Number(env.PORT||8080),env.RENDER?"0.0.0.0":"127.0.0.1");
