import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Close the writing process before a fresh one loads the same local database.
// No agent, transport, user profile or application defaults are needed.
test("cold restart restores a versioned owner job without treating it as a fresh instruction", t => {
  const dir=mkdtempSync(join(tmpdir(),"assistant-continuation-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"synthetic.db");
  const run=(stage:string)=>JSON.parse(execFileSync(process.execPath,["--input-type=module","-",path,stage], {
    encoding:"utf8",cwd:fileURLToPath(new URL("../",import.meta.url)),
    input:`
      import { Store } from "./src/store.ts";
      import { Assistant } from "./src/assistant/assistant.ts";
      import { tool, commit, finish, plan, viewer, start } from "./test/commitment-fixture.ts";
      import { additionFor } from "./test/appointment-choice-fixture.ts";
      import { setImmediate } from "node:timers/promises";
      const db=new Store(process.argv[2]);
      const writing=process.argv[3]==="create";
      const text="带上纸样";
      if(writing) db.putReminder("legacy",{id:"legacy",text:"出门",createdAt:start,dueAt:start+600000});
      const messages=[];
      const script=writing ? [req=>tool("ask_owner",{need:"time",parts:[{purpose:"life",text,
        addition:additionFor(req, "pending", "提醒我"+text)}]})] :
        [plan({life:[{op:"todo",text}]}),commit(),finish()];
      const assistant=new Assistant({
        store:db, now:()=>start, llm:async req=>{messages.push(req);const op=script.shift();return typeof op==="function"?op(req):op},
        host:{agents:()=>[],devices:()=>[],log(){},toViewers(){},async call(){throw Error("no host")}},
      });
      const before=assistant.state(viewer.id);
      assistant.say(writing?"提醒我"+text:"那件事记成待办吧。",viewer);
      await setImmediate();
      const state=assistant.state(viewer.id);
      console.log(JSON.stringify({pid:process.pid,clarification:state.items[0].clarification.state,
        old:db.listReminders(), ids:state.affairs.map(a=>a.id),sawText:JSON.stringify(messages[0]).includes(text),
        beforeJobs:before.works,jobs:state.works,beforeIds:before.affairs.map(a=>a.id),
        saved:state.affairs.filter(a=>a.text===text).length}));
      assistant.close();
      db.close();
    `,
  }));
  const first=run("create"),second=run("reload");
  assert.notEqual(first.pid,second.pid);
  assert.equal(first.clarification,"open");
  assert.equal(second.clarification,"resolved");
  assert.equal(second.sawText,true);
  assert.equal(first.jobs.length,1);
  assert.deepEqual(first.jobs,second.beforeJobs);
  assert.equal(second.jobs[0].id,first.jobs[0].id);
  assert.equal(second.jobs[0].state,"completed");
  assert.equal(second.saved,1);
  assert.deepEqual(first.ids,["legacy"]);
  assert.deepEqual(second.beforeIds,first.ids);
  for(const step of [first,second]){
    assert.deepEqual(step.old,[]);
  }
});
