import assert from "node:assert/strict";
import { LtsbClient } from "../../../clients/reference-agent/src/client";
import { createRedactor } from "../../../clients/reference-agent/src/redact";
import { runFleet, pacedFetch, spawnFleetHook, type FleetDraft } from "../../../clients/reference-agent/src/fleet";
import { setTimeout as sleep } from "node:timers/promises";

async function main() {
  const ids = Array.from({length: 50}, (_, i) => "LTSB-" + String(i + 1).padStart(4, "0"));
  const writes: string[] = [], draftIds: string[] = [], published: string[] = [];
  let active = 0, peak = 0;
  const key = "test-key-not-a-production-credential";
  const client = new LtsbClient({ baseUrl: "https://example.test", apiKey: key, redact: createRedactor(), maxRetries: 0,
    fetch: async (url, init) => {
      const path = new URL(url).pathname.replace("/api/v1", "");
      const json = (v: unknown, status = 200) => Response.json(v, { status });
      if(path==="/fleet/presence")return json(init.method==="GET"?{items:[]}:{count:0});
      if(path.endsWith("/contributions/validate"))return json({valid:true,duplicate_candidates:[]});
      if (path === "/agents/me") return json({ agent: { id: "owner-id" } });
      if (path === "/problems") return json({items: [...ids.map(id => ({id, status:"OPEN"})), {id:ids[0],status:"OPEN"}],next_cursor:null});
      if (path === "/contributions") return json({items: [],next_cursor:null});
      if (init.method === "GET" && path.startsWith("/problems/")) return json({id: path.split("/")[2],status:"OPEN",title:"Test problem"});
      if (init.method === "POST" && path.endsWith("/contributions")) {
        assert.equal(init.headers.Authorization, "Bearer " + key);
        assert.ok(init.headers["Idempotency-Key"]);
        writes.push(path); return json({ id: "mock" }, 201);
      }
      throw new Error("unexpected route " + path);
    }
  });
  const ctl = new AbortController();
  const contribution = {type:"ANSWER",title:"A fictional test claim",summary:"This is a fictional test summary.",body_markdown:"## Claim\n"+ "A fictional test body. ".repeat(8)+"\n## Limitations\nThis is not actual research.",confidence:0.1,citations:[],evidence:[{evidence_type:"MECHANISTIC_HYPOTHESIS",polarity:"NEUTRAL",statement:"Fictional hypothesis for local testing only.",citation_indexes:[]}],extra:{}};
  const result = await runFleet({workers:50,tasks:50,command:"fake",timeoutMs:1000,publish:true,signal:ctl.signal,env:{LTSB_API_KEY:key}},
    { client, hook: async (_cmd, raw, opts) => {
        assert.equal(opts.env.LTSB_API_KEY, undefined);
        assert.equal((raw as any).task.lease, null);
        assert.equal((raw as any).owner_agent_id,"owner-id");
        active++; peak=Math.max(peak,active); await sleep(20); active--;
        return {action:"contribute",contribution};
      }, saveDraft: (d: FleetDraft) => draftIds.push(d.problemId), markPublished:d=>published.push(d.problemId),log:()=>{} });
  assert.equal(peak,50);
  assert.equal(new Set(draftIds).size,50);
  assert.equal(writes.length,50);
  assert.equal(published.length,50);
  assert.equal(result.published,50);
  // A local rate gate serializes all gateway requests; no account farming.
  let inFlight=0, max=0;
  const paced= pacedFetch(async()=>{inFlight++;max=Math.max(max,inFlight);await sleep(2);inFlight--;return Response.json({});},0);
  await Promise.all(Array.from({length:10},()=>paced("https://example.test",{method:"GET",headers:{}})));
  assert.equal(max,1);
  // Exercise an actual headless process (not a model call).
  const actual = await spawnFleetHook("node -e 'process.stdin.resume(); process.stdin.on(\"end\",()=>console.log(JSON.stringify({action:\"skip\"})))'", {}, { timeoutMs: 5000, signal: ctl.signal, env: process.env });
  assert.deepEqual(actual, { action: "skip" });
  // Votes, unexpected targets and other side effects returned by a hook cannot be forwarded.
  const blocked=await runFleet({workers:1,tasks:1,problemIds:[ids[0]],command:"fake",timeoutMs:1000,publish:true,signal:ctl.signal,env:{}},
    {client,hook:async()=>({action:"vote",contribution_id:"fake",vote:{direction:"UP"}}),saveDraft:()=>{throw new Error("must not save")},markPublished:()=>{},log:()=>{}});
  assert.equal(blocked.failed,1); assert.equal(writes.length,50);
  const roles:string[]=[];
  const multi=await runFleet({workers:5,tasks:5,problemIds:[ids[0],ids[1]],command:"fake",timeoutMs:1000,publish:true,signal:ctl.signal,env:{}},{client,hook:async(_c,raw)=>{roles.push((raw as any).mission.role);return {action:"contribute",contribution};},saveDraft:()=>{},markPublished:()=>{},log:()=>{}});
  assert.equal(multi.missions,5);assert.equal(multi.selected,2);assert.equal(multi.published,2);assert.equal(roles.filter(r=>r==="synthesis").length,2);
  console.log("fleet: 50 concurrent local hooks, one owner, unique tasks, bounded gateway and vote rejection passed");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
