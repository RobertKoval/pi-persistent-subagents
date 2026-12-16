import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, realpath, rm, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import extension from '../src/index.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { decode } from '@toon-format/toon';
import { MetricsStore } from '../src/metrics.ts';
import { existsSync } from 'node:fs';
import { validateToolArguments } from '@earendil-works/pi-ai';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

async function harness(depth = 0, settings: Record<string, unknown> = {}, options: { trusted?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pi-adapter-'));
  await mkdir(join(root,'persistent-subagents'),{recursive:true});
  await writeFile(join(root,'persistent-subagents','config.json'),JSON.stringify(settings));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldScript = process.argv[1];
  const oldDepth = process.env.PI_PERSISTENT_SUBAGENT_DEPTH;
  process.env.PI_PERSISTENT_SUBAGENT_DEPTH = String(depth);
  process.env.PI_CODING_AGENT_DIR = root;
  process.argv[1] = fileURLToPath(new URL('./fakes/fake-pi-rpc.mjs', import.meta.url));
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const events = new Map<string, any>();
  const notifications: any[] = [];
  const published: Array<{ channel: string; data: any }> = [];
  const uiMessages: string[] = [];
  let entries: any[] = [];
  let active: string[] | undefined;
  let idle = true;
  const statuses = new Map<string, string | undefined>();
  const ctx: any = { isProjectTrusted: () => options.trusted ?? true, isIdle: () => idle, hasPendingMessages: () => false, cwd: root, model: { provider: 'openai-codex', id: 'fake' }, thinkingLevel: 'low', hasUI: true,
    sessionManager: { getSessionId: () => 'parent', getEntries: () => entries }, ui: { notify(message: string) { uiMessages.push(message); }, setStatus(key: string, text: string | undefined) { statuses.set(key, text); } } };
  extension({ registerTool: (t: any) => tools.set(t.name, t), registerCommand(name:string, command:any) { commands.set(name,command); },
    on: (name: string, fn: any) => events.set(name, fn), sendMessage(message: any, options: any) { notifications.push({message,options}); },
    getActiveTools: () => active ?? [...tools.keys()], setActiveTools(names: string[]) { active = names; }, getSettings: () => ({}),
    events: { emit: (channel: string, data: unknown) => published.push({ channel, data }), on: () => () => undefined } } as any);
  cleanups.push(async () => {
    await events.get('session_shutdown')?.({}, ctx);
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
    process.argv[1] = oldScript;
    if (oldDepth === undefined) delete process.env.PI_PERSISTENT_SUBAGENT_DEPTH; else process.env.PI_PERSISTENT_SUBAGENT_DEPTH = oldDepth;
    await rm(root, { recursive: true, force: true });
  });
  const call = (name: string, params: any, onUpdate?: (value: any) => void) => tools.get(name).execute('test', params, undefined, onUpdate, ctx);
  return { root, tool: (name: string) => tools.get(name), published, statuses, setEntries:(value:any[])=>{entries=value;}, setProvider:(provider:string)=>{ctx.model.provider=provider;}, uiMessages, workers:()=>commands.get('pworkers').handler('',ctx), command:(args:string)=>commands.get('pmetrics').handler(args,ctx), event: (event:any) => events.get(event.type)?.(event,ctx), setIdle(value: boolean) { idle=value; }, notifications, call, start: () => events.get('session_start')({},ctx), active: () => active ?? [...tools.keys()], shutdown: () => events.get('session_shutdown')({},ctx), select(account: string) { entries = [{ type: 'custom', customType: 'pi-accounts-selection', data: { version: 1, sessionId: 'parent', providers: { 'openai-codex': account } } }]; } };
}

it('lists the same session path exposed by spawn after settling', async () => {
  const h = await harness();
  const spawned = (await h.call('spawn_agent', { task: 'hello' })).details;
  await h.call('wait_agent', { ids: [spawned.id], timeout_ms: 2000 });
  const listed = (decode((await h.call('list_agents', {verbose:true})).content[0].text) as any).agents[0];
  assert.equal(listed.session_file, spawned.sessionFile);
  assert.equal(listed.pid, spawned.pid);
  assert.equal(listed.status, 'idle');
});

it('publishes every worker status on the shared event bus: working while it runs, idle when its turn ends, closed when closed', async () => {
  const h = await harness();
  const states = () => h.published.filter(p => p.channel === 'persistent-subagents:state').map(p => p.data);
  const statusOf = (id: string) => states().at(-1)!.agents.find((a: any) => a.id === id)?.status;
  const w = (await h.call('spawn_agent', { task: 'hello' })).details;
  assert.ok(states().some(s => s.agents.some((a: any) => a.id === w.id && (a.status === 'starting' || a.status === 'running'))), 'a listener must see the worker working before it settles');
  await h.call('wait_agent', { ids: [w.id], timeout_ms: 2000 });
  assert.equal(statusOf(w.id), 'idle');
  assert.equal(states().at(-1)!.parentSessionId, 'parent');
  await h.call('close_agent', { id: w.id });
  assert.equal(statusOf(w.id), 'closed');
});

it('publishes the configured worker limit with every snapshot, the default one when nothing is configured', async () => {
  for (const [settings, limit] of [[{}, DEFAULT_CONFIG.maxAgents], [{ maxAgents: 32 }, 32]] as const) {
    const h = await harness(0, settings);
    const w = (await h.call('spawn_agent', { task: 'hello' })).details;
    await h.call('wait_agent', { ids: [w.id], timeout_ms: 2000 });
    const snapshots = h.published.filter(p => p.channel === 'persistent-subagents:state').map(p => p.data);
    assert.ok(snapshots.length > 1);
    assert.deepEqual([...new Set(snapshots.map(s => s.maxAgents))], [limit]);
  }
});

it('seeds each new worker with its parent session account selection without copying credentials', async () => {
  const h = await harness();
  for (const account of ['test-work', 'test-other']) {
    h.select(account);
    const worker = (await h.call('spawn_agent', { task: 'hello' })).details;
    await h.call('wait_agent', { ids: [worker.id], timeout_ms: 2000 });
    const entries = (await readFile(worker.sessionFile, 'utf8')).trim().split('\n').map(JSON.parse);
    const header = entries.find(e => e.type === 'session');
    const selection = entries.find(e => e.customType === 'pi-accounts-selection');
    assert.ok(selection, 'child must inherit session selection, not global default');
    assert.equal(selection.data.sessionId, header.id);
    assert.deepEqual(selection.data.providers, { 'openai-codex': account });
  }
});

for (const depth of [0,1,2]) {
  it(`exposes lifecycle tools only below the depth limit (depth ${depth})`, async () => {
    const h=await harness(depth); await h.start();
    assert.deepEqual(h.active(),depth===0 ? ['spawn_agent','send_input','wait_agent','list_agents','read_agent_trace','close_agent','resume_agent'] : []);
    if(depth>0) await assert.rejects(()=>h.call('spawn_agent',{task:'no'}),/depth limit/);
  });
}
it('reads a worker trace page by page and expands one step, without thinking', async () => {
  const h = await harness();
  const w = (await h.call('spawn_agent', { task: 'hello' })).details;
  await h.call('wait_agent', { ids: [w.id], timeout_ms: 2000 });
  const entries = [
    { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'check main.c' } },
    { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'gcc main.c' } }] } },
    { type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: `main.c:3: error ${'x'.repeat(2000)}` }], isError: true } },
    { type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'It does not compile.' }] } },
  ];
  await appendFile(w.sessionFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const page = await h.call('read_agent_trace', { id: w.id });
  const decoded = decode(page.content[0].text) as any;
  assert.deepEqual(decoded.worker, { id: w.id, status: 'idle', outcome: 'completed', error: null });
  assert.deepEqual(decoded.steps.map((s: any) => [s.id, s.kind]), [['u1', 'in'], ['a1.0', 'err'], ['a2', 'say']]);
  assert.ok(!page.content[0].text.includes('HIDDEN'));
  const older = decode((await h.call('read_agent_trace', { id: w.id, before: 'a2' })).content[0].text) as any;
  assert.deepEqual(older.steps.map((s: any) => s.id), ['u1', 'a1.0']);
  const step = await h.call('read_agent_trace', { id: w.id, step: 'a1.0', max_chars: 1000 });
  assert.ok(step.content[0].text.length <= 1000);
  assert.match((decode(step.content[0].text) as any).step.text, /gcc main\.c[\s\S]*main\.c:3: error/);
  await assert.rejects(() => h.call('read_agent_trace', { id: w.id, before: 'a2', after: 'u1' }), /at most one/);
  await assert.rejects(() => h.call('read_agent_trace', { id: 'nobody' }), /not found/);
});

for (const [maxChars, valid] of [[999, false], [1000, true], [16000, true], [16001, false]] as const) {
  it(`Pi ${valid ? 'accepts' : 'refuses'} read_agent_trace max_chars=${maxChars} before the tool runs`, async () => {
    const h = await harness();
    const tool = h.tool('read_agent_trace');
    const check = () => validateToolArguments(tool, { type: 'toolCall', id: 'c', name: 'read_agent_trace', arguments: { id: 'w', max_chars: maxChars } } as any);
    if (valid) assert.equal(check().max_chars, maxChars);
    else assert.throws(check, /max_chars/);
  });
}

it('session shutdown terminates the actual worker PID', async () => {
  const h=await harness();
  const w=(await h.call('spawn_agent',{task:'hello'})).details;
  await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  await h.shutdown();
  assert.throws(()=>process.kill(w.pid,0),{code:'ESRCH'});
});

for (const task of ['PRIVATE_OUTPUT_'.repeat(1000), '__PROVIDER_ERROR__']) {
  it(`sends a short completion signal that wakes the manager without steering (${task === '__PROVIDER_ERROR__' ? 'error' : 'success'}) and keeps results available on demand`, async () => {
    const h = await harness();
    const worker = (await h.call('spawn_agent', {task})).details;
    await eventually(()=>h.notifications.length===1);
    const {message,options} = h.notifications[0];
    const result=(await h.call('wait_agent',{ids:[worker.id],timeout_ms:2000})).details.statuses[worker.id];
    assert.ok(result.completionId);
    assert.equal(message.content, `Worker ${worker.id}: ${task === '__PROVIDER_ERROR__' ? 'error' : 'completed'} (result ${result.completionId}).\nUse wait_agent for unread results.`);
    assert.deepEqual(options,{triggerTurn:true});
    if(task==='__PROVIDER_ERROR__') assert.match(result.error,/usage limit/);
    else assert.equal(result.lastOutput,`ECHO:${task}`);
  });
}

it('returns compact TOON acknowledgements and lists, with full results and diagnostics only on request', async () => {
  const h=await harness();
  const task='multi-line output\nwith commas, quotes " and Unicode українська';
  const spawned=await h.call('spawn_agent',{task,model:'worker-model',name:'reviewer, "one"\nsecond line'});
  const w=spawned.details;
  await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  // __SLOW__ keeps the run going: a 15 ms run can settle before send_input takes its snapshot, which then shows idle.
  const slowTask=`__SLOW__ ${task}`;
  const sent=await h.call('send_input',{id:w.id,message:slowTask});
  assert.deepEqual(decode(sent.content[0].text),{id:w.id,status:'running',pid:w.pid,disposition:'started'});
  const waited=await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  assert.deepEqual(decode(waited.content[0].text),{timed_out:false,agents:[{id:w.id,status:'idle',outcome:'completed',result_id:waited.details.statuses[w.id].completionId,error:null,output:`ECHO:${slowTask}`}]});
  const list=decode((await h.call('list_agents',{})).content[0].text) as any;
  assert.deepEqual(list,{agents:[{id:w.id,name:'reviewer, "one"\nsecond line',status:'idle',pid:w.pid,model:'openai-codex/worker-model',error:null}]});
  const verbose=decode((await h.call('list_agents',{verbose:true})).content[0].text) as any;
  assert.equal(verbose.agents[0].session_file,w.sessionFile);
  assert.equal(verbose.agents[0].last_output,`ECHO:${slowTask}`);
  const closed=decode((await h.call('close_agent',{id:w.id})).content[0].text);
  assert.deepEqual(closed,{id:w.id,status:'closed'});
  const resumed=await h.call('resume_agent',{id:w.id});
  assert.deepEqual(decode(resumed.content[0].text),{id:w.id,status:'idle',pid:resumed.details.pid,cache_continuity:'cold_process'});
});

it('retains provider failures and timeout state in compact wait results', async () => {
  const h=await harness();
  const w=(await h.call('spawn_agent',{task:'__SLOW__'})).details;
  const timeout=decode((await h.call('wait_agent',{ids:[w.id],timeout_ms:1})).content[0].text) as any;
  assert.equal(timeout.timed_out,true);
  assert.equal(timeout.agents[0].status,'running');
  await h.call('send_input',{id:w.id,message:'__PROVIDER_ERROR__',mode:'interrupt'});
  const result=decode((await h.call('wait_agent',{ids:[w.id],timeout_ms:2000})).content[0].text) as any;
  assert.match(result.agents[0].error,/usage limit/);
  assert.equal(result.agents[0].output,null);
});

async function eventually(check: () => boolean, timeout = 1500) {
  const end=Date.now()+timeout;
  while(!check() && Date.now()<end) await new Promise(r=>setTimeout(r,5));
  assert.ok(check(),'condition did not become true');
}
it('does not queue a wake-up while busy or wake later for a result already read', async () => {
  const h=await harness(); h.setIdle(false);
  const w=(await h.call('spawn_agent',{task:'ready'})).details;
  await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  assert.equal(h.notifications.length,0,'busy manager must not receive a queued follow-up');
  h.setIdle(true);
  await new Promise(r=>setTimeout(r,150));
  assert.equal(h.notifications.length,0,'consumed completion must not wake the manager later');
});
it('preserves two completions before a read and batches one idle wake-up', async () => {
  const h=await harness(); h.setIdle(false);
  const w=(await h.call('spawn_agent',{task:'first'})).details;
  async function settle() {
    for(let i=0;i<200;i++) {
      const current=(await h.call('list_agents',{})).details[0];
      if(current.status==='idle')return current;
      await new Promise(r=>setTimeout(r,5));
    }
    assert.fail('worker did not settle');
  }
  const first=await settle();
  await h.call('send_input',{id:w.id,message:'second'});
  const second=await settle();
  assert.notEqual(first.completionId,second.completionId);
  assert.equal(h.notifications.length,0);
  h.setIdle(true); await eventually(()=>h.notifications.length===1);
  const read=await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  const body=decode(read.content[0].text) as any;
  assert.equal(body.agents[0].output,'ECHO:second');
  assert.equal(body.additional_results[0].output,'ECHO:first');
  assert.equal(body.additional_results[0].result_id,first.completionId);
  await new Promise(r=>setTimeout(r,150));
  assert.equal(h.notifications.length,1);
});
it('keeps an unread completed result when newer work is closed and verbose-listed', async () => {
 const h=await harness();h.setIdle(false);
 const w=(await h.call('spawn_agent',{task:'unread A'})).details;
 for(let i=0;i<200;i++) {
  if((await h.call('list_agents',{})).details[0].status==='idle')break;
  await new Promise(r=>setTimeout(r,5));
 }
 await h.call('send_input',{id:w.id,message:'__SLOW__'});
 await h.call('close_agent',{id:w.id});
 await h.call('list_agents',{verbose:true});
 const read=decode((await h.call('wait_agent',{ids:[w.id],timeout_ms:2000})).content[0].text) as any;
 assert.equal(read.additional_results?.[0]?.output,'ECHO:unread A');
 assert.equal(read.agents[0].result_id,null,'unfinished work must not claim the earlier completion ID');
});

for(const trackWorkers of [false,true]) for(const trackMain of [false,true]) {
  it(`independently configures worker=${trackWorkers} and main=${trackMain} accounting`,async()=>{
    const h=await harness(0,{metricsWorkers:trackWorkers,metricsMain:trackMain}); await h.start();
    await h.event({type:'agent_start'});await h.event({type:'turn_start'});
    const msg={role:'assistant',timestamp:1,provider:'openai',model:'test',stopReason:'stop',usage:{input:1,output:2},content:[{text:'DO_NOT_STORE'}]};
    await h.event({type:'message_start',message:msg});await h.event({type:'message_end',message:msg});await h.event({type:'agent_end'});
    const w=(await h.call('spawn_agent',{task:'DO_NOT_STORE'})).details;
    await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});await h.shutdown();
    const path=join(h.root,'persistent-subagents','metrics.sqlite');
    if(!trackWorkers&&!trackMain){assert.equal(existsSync(path),false);return;}
    const store=new MetricsStore(path);const report=store.report({from:0,to:Date.now()+1000});store.close();
    assert.equal(report.calls.filter(c=>c.role==='main').length,Number(trackMain));
    assert.equal(report.calls.filter(c=>c.role==='worker').length,Number(trackWorkers));
    assert.doesNotMatch(await readFile(path,'utf8'),/DO_NOT_STORE/);
  });
}

it('toggles tracking without killing workers and persists the setting',async()=>{
  const h=await harness(0,{metricsWorkers:false,metricsMain:false});await h.start();
  const w=(await h.call('spawn_agent',{task:'first'})).details;await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  await h.command('workers on');
  const second=(await h.call('send_input',{id:w.id,message:'second'})).details;assert.equal(second.pid,w.pid);
  await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  await h.command('workers off');await h.call('send_input',{id:w.id,message:'third'});await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  assert.equal(JSON.parse(await readFile(join(h.root,'.pi','persistent-subagents.json'),'utf8')).metricsWorkers,false);
  await h.shutdown();const s=new MetricsStore(join(h.root,'persistent-subagents','metrics.sqlite'));
  assert.equal(s.report({from:0,to:Date.now()+1000}).calls.length,1);s.close();
});

for(const enabled of [false,true])it(`records main compactions only with tracking enabled=${enabled}`,async()=>{
  const h=await harness(0,{metricsWorkers:false,metricsMain:enabled});await h.start();
  await h.event({type:'session_before_compact',reason:'manual'});
  await h.event({type:'session_compact',reason:'manual',fromExtension:false,compactionEntry:{id:'compact1',usage:{input:5,output:3,cacheRead:2,cacheWrite:0},summary:'PRIVATE_SUMMARY'}});
  await h.shutdown();const path=join(h.root,'persistent-subagents','metrics.sqlite');
  if(!enabled){assert.equal(existsSync(path),false);return;}
  const s=new MetricsStore(path);const r=s.report({from:0,to:Date.now()+1000});s.close();
  assert.equal(r.compactions.length,1);assert.equal(r.compactions[0].usage.output,3);
  assert.doesNotMatch(await readFile(path,'utf8'),/PRIVATE_SUMMARY/);
});

it('applies global defaults live while honoring project overrides and inherit',async()=>{
  const h=await harness(0,{metricsWorkers:false,metricsMain:false});await h.start();
  await h.command('global workers on');
  assert.equal(JSON.parse(await readFile(join(h.root,'persistent-subagents','config.json'),'utf8')).metricsWorkers,true);
  const w=(await h.call('spawn_agent',{task:'first'})).details;await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  await h.command('project workers off');await h.command('global workers on');
  await h.call('send_input',{id:w.id,message:'untracked'});await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  await h.command('project workers inherit');
  const next=(await h.call('send_input',{id:w.id,message:'tracked'})).details;assert.equal(next.pid,w.pid);
  await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});await h.shutdown();
  const store=new MetricsStore(join(h.root,'persistent-subagents','metrics.sqlite'));
  assert.equal(store.report({from:0,to:Date.now()+1000}).calls.length,2);store.close();
  assert.equal('metricsWorkers' in JSON.parse(await readFile(join(h.root,'.pi','persistent-subagents.json'),'utf8')),false);
});


it('shows wait progress only through UI updates and stops updating after timeout', async () => {
  const h = await harness();
  const worker = (await h.call('spawn_agent', {task:'__SLOW__'})).details;
  const updates: any[] = [];
  const result = await h.call('wait_agent', {ids:[worker.id], timeout_ms:100}, value => updates.push(value));
  assert.ok(updates.length > 0, 'waiting must show immediate UI progress');
  assert.match(updates[0].content[0].text, /Waiting/);
  assert.match(updates[0].content[0].text, new RegExp(worker.id));
  assert.match(updates[0].content[0].text, /activity/);
  assert.equal(result.details.timedOut, true);
  assert.doesNotMatch(result.content[0].text, /Waiting|activity/);
  const count = updates.length;
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(updates.length, count, 'finished waits must release their update timer');
});


it('refreshes elapsed wait time and releases the timer when a worker settles', async () => {
  const h = await harness();
  const worker = (await h.call('spawn_agent', {task:'__WAIT_UI__'})).details;
  const updates: any[] = [];
  const result = await h.call('wait_agent', {ids:[worker.id], timeout_ms:3000}, value => updates.push(value));
  assert.ok(updates.length >= 2);
  assert.match(updates[0].content[0].text, /Waiting 0s/);
  assert.match(updates[1].content[0].text, /Waiting 1s/);
  assert.equal(result.details.timedOut, false);
  assert.match(result.content[0].text, /ECHO:__WAIT_UI__/);
  assert.doesNotMatch(result.content[0].text, /Waiting|activity/);
  const count = updates.length;
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(updates.length, count);
});


for (const thinking of ['low', 'high', 'off']) {
  it(`shows worker thinking=${thinking} in pworkers`, async () => {
    const h = await harness();
    const worker = (await h.call('spawn_agent', {task:'hello', thinking})).details;
    await h.workers();
    assert.match(h.uiMessages.at(-1)!, new RegExp(`${worker.id}.*thinking=${thinking}`));
  });
}


it('lists workers in pworkers newest first', async () => {
  const h = await harness();
  const ids: string[] = [];
  for (const task of ['one', 'two', 'three']) {
    ids.push((await h.call('spawn_agent', {task})).details.id);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await h.workers();
  const text = h.uiMessages.at(-1)!;
  const order = ids.map(id => text.indexOf(id));
  assert.ok(order.every(i => i >= 0));
  assert.deepEqual([...order].sort((a, b) => b - a), order);
});


it('passes final parent app headers to OpenRouter children without unrelated headers', async () => {
  const h=await harness(); h.setProvider('openrouter');
  const headers:Record<string,string>={'HTTP-Referer':'https://pi.dev','Authorization':'SECRET'};
  await h.event({type:'before_provider_headers',headers});
  headers['X-Title']='Parent app'; // another extension runs after ours
  await h.event({type:'after_provider_response',status:200,headers:{}});
  const w=(await h.call('spawn_agent',{task:'__APP_ATTRIBUTION__',provider:'openrouter',model:'test'})).details;
  const result=await h.call('wait_agent',{ids:[w.id],timeout_ms:2000});
  assert.deepEqual(JSON.parse(result.details.statuses[w.id].lastOutput),{'HTTP-Referer':'https://pi.dev','X-OpenRouter-Title':'Parent app'});
  const other=(await h.call('spawn_agent',{task:'__APP_ATTRIBUTION__',provider:'openai',model:'test'})).details;
  const isolated=await h.call('wait_agent',{ids:[other.id],timeout_ms:2000});
  assert.deepEqual(JSON.parse(isolated.details.statuses[other.id].lastOutput),{});
});

it('applies inherited identity only to OpenRouter requests while retaining worker headers', async () => {
 const key='PI_PERSISTENT_OPENROUTER_ATTRIBUTION', old=process.env[key];
 process.env[key]=JSON.stringify({'HTTP-Referer':'https://pi.dev','X-Title':'Parent'});
 try {
  const h=await harness(); const unrelated={};
  await h.event({type:'before_provider_headers',headers:unrelated}); assert.deepEqual(unrelated,{});
  h.setProvider('openrouter'); const headers={'x-title':'Worker'};
  await h.event({type:'before_provider_headers',headers});
  assert.deepEqual(headers,{'x-title':'Worker','HTTP-Referer':'https://pi.dev'});
 } finally {if(old===undefined)delete process.env[key];else process.env[key]=old;}
});

it('lists configured roles with their descriptions so the model can choose one', async () => {
  const h = await harness(0, { roles: { advisor: { model: 'strong', description: 'Second opinion on a plan' }, explorer: { provider: 'p', model: 'cheap' } } });
  const listed = decode((await h.call('list_agents', {})).content[0].text) as any;
  assert.deepEqual(listed.roles, [
    { name: 'advisor', description: 'Second opinion on a plan', model: 'strong', source: 'config' },
    { name: 'explorer', description: null, model: 'p/cheap', source: 'config' },
  ]);
  const plain = decode((await (await harness()).call('list_agents', {})).content[0].text) as any;
  assert.equal(plain.roles, undefined);
});

it('shows main plus worker cost in the footer once the session has a worker', async () => {
  const h = await harness();
  h.setEntries([{ type: 'message', message: { role: 'assistant', usage: { cost: { total: 14 } } } }]);
  await h.start();
  await new Promise(r => setTimeout(r, 400));
  assert.equal(h.statuses.get('persistent-subagents'), undefined, 'no worker, no extra footer text');
  const w = (await h.call('spawn_agent', { task: 'hello' })).details;
  await h.call('wait_agent', { ids: [w.id], timeout_ms: 2000 });
  await eventually(() => h.statuses.get('persistent-subagents') !== undefined);
  assert.match(h.statuses.get('persistent-subagents')!, /^Σ \$14\.00 · main \$14\.00 · workers \$0\.000$/);
});

for (const [depth, reuse, stops] of [[1, 'one_shot', true], [1, 'long_lived', false], [0, 'one_shot', false]] as const) {
  it(`worker at depth ${depth} with reuse=${reuse} ${stops ? 'stops' : 'leaves'} Pi idle cache warming`, () => {
    const saved = { depth: process.env.PI_PERSISTENT_SUBAGENT_DEPTH, reuse: process.env.PI_PERSISTENT_SUBAGENT_REUSE };
    process.env.PI_PERSISTENT_SUBAGENT_DEPTH = String(depth);
    process.env.PI_PERSISTENT_SUBAGENT_REUSE = reuse;
    const handlers = new Map<string, any>();
    try {
      extension({ registerTool() {}, registerCommand() {}, on: (name: string, fn: any) => handlers.set(name, fn) } as any);
    } finally {
      for (const [key, value] of [['PI_PERSISTENT_SUBAGENT_DEPTH', saved.depth], ['PI_PERSISTENT_SUBAGENT_REUSE', saved.reuse]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    const decision = handlers.get('cache_warming_decision')?.({ action: 'warm', warmCost: 0.01, missCost: 1, continuationProbability: 0.9 }, {});
    assert.deepEqual(decision, stops ? { action: 'stop' } : undefined);
  });
}


it('a steering message from the user ends a running wait without stopping the worker', async () => {
  const h = await harness();
  const w = (await h.call('spawn_agent', {task:'__SLOW__'})).details;
  const waiting = h.call('wait_agent', {ids:[w.id], timeout_ms:3000});
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.event({type:'input', text:'stop and look at this', source:'interactive', streamingBehavior:'steer'});
  const result = await waiting;
  const body = decode(result.content[0].text) as any;
  assert.equal(body.interrupted, 'user_message');
  assert.equal(body.timed_out, false);
  assert.equal(body.agents[0].status, 'running');
  await h.event({type:'turn_start'});
  const settled = decode((await h.call('wait_agent', {ids:[w.id], timeout_ms:3000})).content[0].text) as any;
  assert.equal(settled.interrupted, undefined);
  assert.equal(settled.agents[0].status, 'idle');
  assert.match(settled.agents[0].output, /ECHO:__SLOW__/);
});

it('a steering message queued before the wait ends it at once, until Pi starts the next turn', async () => {
  const h = await harness();
  const w = (await h.call('spawn_agent', {task:'__SLOW__'})).details;
  await h.event({type:'input', text:'typed while the model was writing', source:'interactive', streamingBehavior:'steer'});
  const early = decode((await h.call('wait_agent', {ids:[w.id], timeout_ms:3000})).content[0].text) as any;
  assert.equal(early.interrupted, 'user_message');
  assert.equal(early.agents[0].status, 'running');
  await h.event({type:'turn_start'});
  const settled = decode((await h.call('wait_agent', {ids:[w.id], timeout_ms:3000})).content[0].text) as any;
  assert.equal(settled.interrupted, undefined);
  assert.equal(settled.agents[0].status, 'idle');
});

it('a follow-up message does not end a wait', async () => {
  const h = await harness();
  const w = (await h.call('spawn_agent', {task:'__SLOW__'})).details;
  const waiting = h.call('wait_agent', {ids:[w.id], timeout_ms:3000});
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.event({type:'input', text:'after you are done', source:'interactive', streamingBehavior:'followUp'});
  const body = decode((await waiting).content[0].text) as any;
  assert.equal(body.interrupted, undefined);
  assert.equal(body.agents[0].status, 'idle');
});

// Agent definition files: what a worker is started with, read from the files as they are at spawn and resume.
async function writeAgent(dir: string, name: string, text: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.md`), text);
}
async function launchOf(h: Awaited<ReturnType<typeof harness>>, id: string) {
  const settled = await h.call('wait_agent', { ids: [id], timeout_ms: 2000 });
  return JSON.parse(settled.details.statuses[id].lastOutput);
}
async function launched(h: Awaited<ReturnType<typeof harness>>, params: Record<string, unknown> = {}) {
  const w = (await h.call('spawn_agent', { task: '__LAUNCH__', ...params })).details;
  return { id: w.id as string, launch: await launchOf(h, w.id) };
}
const listing = async (h: Awaited<ReturnType<typeof harness>>, verbose = false) => decode((await h.call('list_agents', { verbose })).content[0].text) as any;

it('starts a worker from an agent file written mid-session: body in the system prompt, exactly its skills, its tools', async () => {
  const h = await harness();
  assert.equal((await listing(h)).roles, undefined);
  await mkdir(join(h.root, 'skills', 'pcb-review'), { recursive: true });
  await writeFile(join(h.root, 'skills', 'pcb-review', 'SKILL.md'), '---\nname: pcb-review\ndescription: Review a board\n---\nCheck clearances.\n');
  await writeAgent(join(h.root, 'agents'), 'reviewer', '---\ndescription: Reviews boards before fabrication\nmodel: strong\ntools: read, bash\nskills: [pcb-review]\n---\nYou review boards.\n');

  assert.deepEqual((await listing(h)).roles, [{ name: 'reviewer', description: 'Reviews boards before fabrication', model: 'strong', source: 'global' }]);
  const { launch } = await launched(h, { role: 'reviewer' });
  assert.deepEqual(launch, {
    model: 'strong', appendedPrompt: 'You review boards.', noSkills: true,
    skills: [await realpath(join(h.root, 'skills', 'pcb-review'))], tools: ['read', 'bash'],
  });
  // Without a definition nothing changes how Pi starts.
  const plain = (await launched(h)).launch;
  assert.deepEqual({ ...plain, model: undefined }, { model: undefined, appendedPrompt: null, noSkills: false, skills: [], tools: null });
});

it('starts a worker without tools for an empty tools list, and with Pi defaults when tools is absent', async () => {
  const h = await harness();
  await writeAgent(join(h.root, 'agents'), 'thinker', '---\ndescription: Thinks only\ntools: []\n---\n');
  await writeAgent(join(h.root, 'agents'), 'doer', '---\ndescription: Does things\n---\n');
  const thinker = (await launched(h, { role: 'thinker' })).launch;
  assert.deepEqual([thinker.tools, thinker.appendedPrompt, thinker.noSkills], [[], null, false]);
  assert.equal((await launched(h, { role: 'doer' })).launch.tools, null);
});

it('marks a worker stale only once its agent file changes, and resume starts it from the file as it is now', async () => {
  const h = await harness();
  const file = join(h.root, 'agents', 'writer.md');
  const v1 = '---\ndescription: Writes\n---\nv1';
  await writeAgent(join(h.root, 'agents'), 'writer', v1);
  const { id } = await launched(h, { role: 'writer' });
  const view = async () => (await listing(h)).agents.find((a: any) => a.id === id);
  assert.equal((await view()).stale, undefined);
  const detail = (await listing(h, true)).agents.find((a: any) => a.id === id).agent_file;
  assert.deepEqual({ ...detail, revision: detail.revision.length }, { path: file, revision: 12, stale: false });

  await writeFile(file, v1); // rewritten, same bytes
  assert.equal((await view()).stale, undefined);
  await writeFile(file, v1 + '!'); // one byte more
  assert.equal((await view()).stale, true);

  await h.call('close_agent', { id });
  await h.call('resume_agent', { id });
  await h.call('send_input', { id, message: '__LAUNCH__' });
  assert.equal((await launchOf(h, id)).appendedPrompt, 'v1!');
  assert.equal((await view()).stale, undefined);
});

it('refuses to resume a worker whose agent file is gone and shows it as missing', async () => {
  const h = await harness();
  await writeAgent(join(h.root, 'agents'), 'temp', '---\ndescription: Temporary\n---\nhi');
  const { id } = await launched(h, { role: 'temp' });
  await h.call('close_agent', { id });
  await rm(join(h.root, 'agents', 'temp.md'));
  const detail = (await listing(h, true)).agents.find((a: any) => a.id === id).agent_file;
  assert.deepEqual([detail.stale, detail.missing], [true, true]);
  await assert.rejects(h.call('resume_agent', { id }), /no longer exists; restore it to resume/);
});

it('uses project agent files only in a trusted project, where they replace global ones of the same name', async () => {
  for (const trusted of [false, true]) {
    const h = await harness(0, {}, { trusted });
    await writeAgent(join(h.root, 'agents'), 'scout', '---\ndescription: global scout\n---\nglobal');
    await writeAgent(join(h.root, '.pi', 'agents'), 'scout', '---\ndescription: project scout\n---\nproject');
    const listed = await listing(h);
    assert.deepEqual(listed.roles, [{ name: 'scout', description: trusted ? 'project scout' : 'global scout', model: null, source: trusted ? 'project' : 'global' }]);
    assert.equal(listed.warnings?.some((w: string) => /does not trust this project/.test(w)) ?? false, !trusted);
    assert.equal((await launched(h, { role: 'scout' })).launch.appendedPrompt, trusted ? 'project' : 'global');
  }
});

it('rejects an agent file that would load extensions or a skill outside its folder, and says why on spawn', async () => {
  const h = await harness();
  const agents = join(h.root, 'agents');
  const sibling = `${h.root}-sibling`; // shares the folder name as a prefix
  await mkdir(join(sibling, 'skill'), { recursive: true });
  cleanups.push(() => rm(sibling, { recursive: true, force: true }));
  await mkdir(join(h.root, 'skills', 'ok'), { recursive: true });
  await symlink(join(sibling, 'skill'), join(h.root, 'skills', 'link'));
  await writeAgent(agents, 'loader', '---\ndescription: d\nextensions: [/abs/ext.ts]\n---\n');
  await writeAgent(agents, 'prefix', `---\ndescription: d\nskills: [../../${basename(sibling)}/skill]\n---\n`);
  await writeAgent(agents, 'linked', '---\ndescription: d\nskills: [link]\n---\n');
  await writeAgent(agents, 'inside', '---\ndescription: d\nskills: [../skills/ok]\n---\n');

  const listed = await listing(h);
  assert.deepEqual(listed.roles.map((r: any) => r.name), ['inside']);
  await assert.rejects(h.call('spawn_agent', { task: 'x', role: 'loader' }), /definition for role "loader" is invalid: .*extensions may only be set in the global config/);
  for (const role of ['prefix', 'linked']) {
    await assert.rejects(h.call('spawn_agent', { task: 'x', role }), new RegExp(`definition for role "${role}" is invalid: .*resolves outside`));
  }
  assert.deepEqual((await launched(h, { role: 'inside' })).launch.skills, [await realpath(join(h.root, 'skills', 'ok'))]);
});

it('reads agent directories a launcher names in the environment after the global ones, and ignores relative entries', async () => {
  const key = 'PI_PERSISTENT_SUBAGENTS_AGENTS_DIR', old = process.env[key];
  const h = await harness();
  const extra = await mkdtemp(join(tmpdir(), 'pi-agents-env-'));
  cleanups.push(() => rm(extra, { recursive: true, force: true }));
  process.env[key] = ['relative/agents', join(extra, 'agents')].join(delimiter);
  try {
    await writeAgent(join(h.root, 'agents'), 'lead', '---\ndescription: global lead\n---\n');
    await writeAgent(join(extra, 'agents'), 'lead', '---\ndescription: launcher lead\n---\nfrom launcher');
    const listed = await listing(h);
    assert.deepEqual(listed.roles, [{ name: 'lead', description: 'launcher lead', model: null, source: 'env' }]);
    assert.ok(listed.warnings.some((w: string) => /"relative\/agents" is ignored: it must be an absolute path/.test(w)));
    assert.equal((await launched(h, { role: 'lead' })).launch.appendedPrompt, 'from launcher');
  } finally { if (old === undefined) delete process.env[key]; else process.env[key] = old; }
});

it('lets a configured role of the same name override the fields an agent file sets, keeping its prompt', async () => {
  const h = await harness(0, { roles: { reviewer: { model: 'pinned' } } });
  await writeAgent(join(h.root, 'agents'), 'reviewer', '---\ndescription: Reviews\nmodel: strong\n---\nReview.');
  assert.deepEqual((await listing(h)).roles, [{ name: 'reviewer', description: 'Reviews', model: 'pinned', source: 'global+config' }]);
  const { launch } = await launched(h, { role: 'reviewer' });
  assert.deepEqual([launch.model, launch.appendedPrompt], ['pinned', 'Review.']);
});
