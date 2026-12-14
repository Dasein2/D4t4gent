import assert from "node:assert/strict";
import { it } from "node:test";
import { harness, plan, queries } from "./support-phase6.js";
import { inPath, scenarioAmount } from "../web/canvases.js";
import { findingValue } from "../src/agent/analysis-workflow.js";

it("uses exact percentages and compounds bounded scenario factors before rounding", () => {
  assert.equal(findingValue("0.12555", "percent"), "12.56%");
  assert.equal(findingValue("-0.00005", "percent"), "-0.01%");
  assert.equal(scenarioAmount("123.4500",[10,-5]),"129.01");
  assert.equal(scenarioAmount("9007199254740993.995",[0,0]),"9007199254740994.00");
  assert.equal(scenarioAmount("123",[301,0]),null);
  const trail = new Map([[1,{table:"a",index:0,value:"华东"}],[2,{table:"a",index:1,value:"上海"}]]);
  assert.equal(inPath(trail,"a",["华东","南京"]),false);
  assert.equal(inPath(trail,"b",["华东","南京"]),true);
  trail.delete(2);
  assert.equal(inPath(trail,"a",["华东","南京"]),true);
});

it("saves a verified canvas, serializes writers, restores old versions across tasks and rechecks ownership", async () => {
  const h = await harness((turn,ids) => {
    if (!turn) return plan;
    if (turn===1) return queries[0]!;
    if (turn===2) return {name:"presentation_publish",args:{dashboard:{result_id:ids.at(-1),title:"销售",dimension:"region",measure:"amount",rows:[0,1]}}};
    return {content:"[[dashboard]]"};
  }, {canvases:true});
  try {
    const {task}=await h.run("地区销售仪表板");
    assert.equal(task.status,"succeeded",JSON.stringify(task.error));
    const session=h.session.id;
    const url=()=>h.base+"/v1/sessions/"+session+"/canvases";
    const post=(body:unknown,id="")=>fetch(url()+id,{method:"POST",headers:{...h.auth,"content-type":"application/json"},body:JSON.stringify(body)});
    const response=await post({task_id:task.id,title:"分析一"});
    assert.equal(response.status,201);
    const {id}=await response.json() as any;
    assert.match(id,/^board_[a-f0-9]{32}$/);
    const read=(version?:number)=>h.service.canvases.read(session,h.owner,id,version);
    const change=(body:unknown)=>h.service.canvases.change(session,h.owner,id,body);
    const before=h.session.db.snapshot().queries.used;
    assert.equal((await fetch(url()+"/"+id,{headers:{...h.auth,"x-caller-id":"other"}})).status,404);
    assert.equal((await post({action:"style",revision:1,style:{theme:"url(evil)"}},"/"+id)).status,400);
    const races=await Promise.allSettled([1,2].map(()=>change({action:"style",revision:1,style:{theme:"ocean",layout:"pair"}})));
    assert.equal(races.filter(r=>r.status==="fulfilled").length,1);
    assert.ok(races.some(r=>r.status==="rejected"&&r.reason.code==="REVISION_CONFLICT"));
    await change({action:"interact",revision:2,input:{surface_id:id,revision:2,idempotency_key:"test-line-01",action:"restyle",component_id:"trend",kind:"line"}});
    const ref=h.ids[0]+"#row=0&col=1";
    await change({action:"scenario",revision:3,title:"增长",ref,shifts:[10,-5]});
    await assert.rejects(change({action:"scenario",revision:4,title:"坏数据",ref:"res_abcdefgh#row=0&col=1",shifts:[0,0]}));
    assert.equal((await read()).scenarios.length,1);
    assert.equal(h.session.db.snapshot().queries.used,before);
    assert.equal(h.session.listTasks().length,1);
    h.reset(1);
    const next=await h.run("第二次分析");
    await change({action:"replace",revision:4,task_id:next.task.id});
    assert.equal((await read()).source_task,next.task.id);
    assert.equal((await read()).scenarios.length,0);
    await h.restart();
    assert.equal((await read(2)).style.theme,"ocean");
    await change({action:"restore",revision:5,version:4});
    const restored=await read();
    assert.equal(restored.source_task,task.id);
    assert.equal(restored.revision,6);
    assert.equal((restored.snapshot.messages[0] as any).createSurface.surfaceId,id);
    assert.equal((restored.snapshot.messages[0] as any).createSurface.dataModel.nodes.find((x:any)=>x.id==="trend").kind,"line");
    assert.equal((await h.service.readPresentation(task.id,h.owner)).revision,1);
    await change({action:"favorite",revision:6,favorite:true});
    assert.equal((await h.service.canvases.list(session,h.owner))[0]?.favorite,true);
    await h.service.deleteSession(session,h.owner);
    await assert.rejects(read(),{code:"NOT_FOUND"});
  } finally {await h.close();}
});
