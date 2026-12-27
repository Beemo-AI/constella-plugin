import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { CLI, fakeApiEnv, fakeApi, FAKE_KEY, makeRepo, removeDir, run, tempDir } from './helpers.mjs';

const session = '01987654-bbbb-cccc-dddd-eeeeeeeeeeee';
const episode = '01234567-8888-9000-abcd-123456789abc';
const codex = message => ({type:'event_msg', payload:{type:'user_message',message}});
const start = {type:'session_meta', payload:{id:session}};
const manual = codex('[$constella:generate-memory](/installed/skills/generate-memory/SKILL.md)');
const meta = (history_mode, source='exec') => ({type:'session_meta', payload:{id:session,history_mode,source}});
const completed = (id, type, ...parts) => ({
  type:'event_msg', payload:{type:'item_completed',thread_id:session,item:{
    id,type,content:parts.map(text=>typeof text==='string' ? {type:type==='UserMessage'?'text':'Text',text} : text)
  }}
});
const user = (id,...parts) => completed(id,'UserMessage',...parts);
const started = id => ({type:'event_msg',payload:{type:'item_started',thread_id:session,item:{type:'UserMessage',id}}});
const assistant = (id,...parts) => completed(id,'AgentMessage',...parts);
const raw = text => ({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}});
const command = '$constella:generate-memory --repo sandbox/desktop';
const withTurn = (event,turn_id,type=event.payload.type) => ({
  ...event,payload:{...event.payload,type,turn_id}
});

async function setup(t, agent='codex') {
  const home = tempDir();
  const file = agent === 'codex'
    ? path.join(home,'sessions','2026','12','16','rollout-2026-12-16T10-00-00-'+session+'.jsonl')
    : path.join(home,'projects','-tmp-sandbox',session+'.jsonl');
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const api = await fakeApi(req => ({status:200,body:req.url.endsWith('/coding-snapshots')
    ? {episode_id:episode,status:'queued',turn_count:req.body.turns.length,scope:'me'}
    : {episode_id:episode,status:req.url.endsWith('/share')?'shared':'revoked',team_id:req.body.team_id}}));
  const env = fakeApiEnv({CONSTELLA_HOME:home,HOME:home, CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,CONSTELLA_API_URL:api.url, CONSTELLA_API_KEY:FAKE_KEY,
    ...(agent==='codex'?{CODEX_THREAD_ID:session}:{CLAUDE_SESSION_ID:session})});
  t.after(async()=>{await api.close();removeDir(home);});
  return {api,file,env,
    write:rows=>fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n'),
    cli:(...args)=>run(CLI,args,{env,cwd:home})};
}

test('manual Codex snapshot sends only visible turns up to invocation and explicit targets',async t=>{
  const {api,write,cli}=await setup(t);
  write([start,codex('# AGENTS.md instructions for /tmp/test'),codex('Login policy?'),{type:'response_item',payload:{type:'function_call_output',output:'private tool output'}},
    {type:'event_msg',payload:{type:'agent_reasoning',text:'private reasoning'}},
    {type:'event_msg',payload:{type:'agent_message',message:'Use OIDC.'}},manual,
    {type:'event_msg',payload:{type:'agent_message',message:'Uploading...'}}]);
  const result=await cli('generate-memory','--repo','Fullbloom/API','--repo','https://github.com/fullbloom/Frontend.git');
  assert.equal(result.code,0,result.stdout);
  assert.deepEqual(api.requests[0].body,{
    agent:'codex',session_id:session,turns:[{role:'user',text:'Login policy?'},{role:'assistant',text:'Use OIDC.'}],
    places:[{repo:'fullbloom/api'},{repo:'fullbloom/frontend'}],completeness:'full'
  });
  assert.equal(api.requests.length,1);
  assert.equal(api.requests[0].url,'/platform/v1/me/coding-snapshots');
  assert.equal(JSON.parse(result.stdout).scope,'me');
  assert.doesNotMatch(result.stdout,/Login policy|OIDC|SECRET/);
});

test('paginated exec and CLI send only ordered display text before the command', async t=>{
  const {api,write,cli}=await setup(t);
  for (const source of ['exec','cli']) {
    write([meta('paginated',source),raw('Question'),started('u'),user('u','Question','Second line'),
      completed('r','Reasoning','private'),completed('t','CommandExecution','private'),
      {type:'response_item',payload:{type:'function_call_output',output:'private'}},
      assistant('a','First',{type:'text',text:'private'},'Second'),raw(command),source==='exec' ? user('cmd',command) :
        user('cmd','$constella:generate-memory','--repo sandbox/desktop'),assistant('after','private')]);
    const result=await cli('generate-memory','--repo','sandbox/desktop');
    assert.equal(result.code,0,result.stdout);
    assert.doesNotMatch(result.stdout+result.stderr,/Question|private/);
    assert.deepEqual(api.requests.at(-1).body,{
      agent:'codex',session_id:session,places:[{repo:'sandbox/desktop'}],completeness:'full',
      turns:[{role:'user',text:'Question\nSecond line'},{role:'assistant',text:'First\nSecond'}]
    });
  }
  assert.equal(api.requests.length,2);
});

test('mirrored events and repeated IDs count once, separate exchanges survive replay',async t=>{
  const {api,write,cli}=await setup(t);
  const q=user('q','Question'), a=assistant('a','Answer');
  const legacyAnswer={type:'event_msg',payload:{type:'agent_message',message:'Answer'}};
  for (const mode of ['legacy','paginated']) {
    write([meta(mode),raw('Question'),codex('Question'),q,q,a,legacyAnswer,
      user('q2','Question'),codex('Question'),legacyAnswer,assistant('a2','Answer'),
      codex(command),user('c',command)]);
    const result=await cli('generate-memory');
    assert.equal(result.code,0,result.stdout);
    const exchange=[{role:'user',text:'Question'},{role:'assistant',text:'Answer'}];
    assert.deepEqual(api.requests.at(-1).body.turns,[...exchange,...exchange]);
  }
  assert.equal(api.requests.length,2);
});

test('Codex rejects stale, conflicting or malformed consent without sending a request',async t=>{
  const {api,write,cli}=await setup(t);
  const paginated=meta('paginated'), q=user('q','Question'), c=user('cmd',command);
  const objection=user('no','Do not save');
  const otherThread={...c,payload:{...c.payload,thread_id:episode}};
  for (const rows of [
    [start,codex('Question'),manual,objection],
    [start,codex('Question'),q,manual,q],
    [start,codex('Question'),manual,codex(null)],
    [start,codex('Question'),{...manual,payload:{...manual.payload,images:['private']}}],
    [start,codex('Question'),manual,user('no',null)],
    [start,codex('Question'),manual,codex('<system-reminder>cancel</system-reminder>')],
    [start,codex('Question'),codex('<command-name>/generate-memory</command-name> do not save')],
    [start,codex('Question'),codex('<command-name>/generate-memory</command-name>')],
    [meta('future'),codex('Question'),manual],
    [start,codex('Question'),manual,paginated],
    [paginated,codex('Question'),manual],
    [paginated,q,c,codex('Do not save')],
    [paginated,q,c,started('no')],
    [paginated,q,c,q],
    [paginated,q,c,objection,c],
    [paginated,q,c,{...c,payload:{...c.payload,turn_id:'another'}}],
    [paginated,q,c,user('cmd','Do not save')],
    [paginated,q,c,user('no')],
    [paginated,q,c,user('no',{type:'Text',text:'Do not save'})],
    [paginated,q,c,user('no',{type:'text',text:null})],
    [paginated,q,c,user('no','   ')],
    [paginated,q,user('c',command,{type:'image',url:'private'})],
    [paginated,q,user('c',command,'Do not save')],
    [paginated,q,user('',command)],
    [paginated,q,user('c',manual.payload.message+' do not save '+manual.payload.message)],
    [paginated,q,raw(command),assistant('a',command)],
    [paginated,q,otherThread],
    [paginated,user('q',FAKE_KEY),c],
    [paginated,user('q','x'.repeat(500001)),c],
    [paginated,q,...Array.from({length:2000},(_,i)=>assistant(String(i),'A')),c],
  ]) {
    write(rows);
    const result=await cli('generate-memory');
    assert.equal(result.code,1,JSON.stringify(rows.at(-1)));
    assert.doesNotMatch(result.stdout+result.stderr,/SECRET|Question|Do not save/);
    assert.equal(api.requests.length,0);
  }
});

test('Codex requires a pending command to match its completion without intervening user actions',async t=>{
  const {api,write,cli}=await setup(t);
  const history=[meta('paginated'),user('q','Question')];
  const done=withTurn(user('cmd',command),'save');
  const begin=withTurn(done,'save','item_started');
  const invalid=[
    [begin,user('no','Do not save'),done],
    [withTurn(user('cmd','Do not save'),'save','item_started'),done],
    [withTurn(begin,'another'),done],
    [withTurn(begin,undefined),done],
    [begin,withTurn(codex(command),'another'),done],
    [begin,codex(command),assistant('a','Progress'),done],
    [withTurn(user('cmd',command,{type:'image'}),'save','item_started'),done],
    [begin,codex('Do not save'),user('no','Do not save'),done],
    [begin,withTurn(user('another',command),'save'),done],
  ];
  const codes=[];
  for (const events of invalid) {
    write([...history,...events]);
    codes.push((await cli('generate-memory')).code);
  }
  assert.deepEqual(codes,invalid.map(()=>1));
  assert.equal(api.requests.length,0);
  for (const events of [[begin,done],[begin,codex(command),done],[withTurn(started('cmd'),'save'),done]]) {
    write([...history,...events]);
    assert.equal((await cli('generate-memory')).code,0);
    assert.deepEqual(api.requests.at(-1).body.turns,[{role:'user',text:'Question'}]);
  }
});

test('only the authorized prefix counts toward turn and text limits, even with later activity',async t=>{
  const {api,write,cli}=await setup(t);
  for (const history of [
    [user('q','Q'),...Array.from({length:1999},(_,i)=>assistant(String(i),'A'))],
    [user('q','Q'.repeat(500000))],
  ]) {
    const rows=[meta('paginated'),...history,user('cmd',command),assistant('progress','Working')];
    write(rows);
    const result=await cli('generate-memory');
    assert.equal(result.code,0,result.stdout);
    const {turns}=api.requests.at(-1).body;
    assert.equal(turns.length,history.length);
    assert.equal(turns.at(-1).text,history.at(-1).payload.item.content[0].text);
    for (const later of [user('no','Do not save'),user('again',command)]) {
      write([...rows,later]);
      assert.equal((await cli('generate-memory')).code,1);
    }
  }
  assert.equal(api.requests.length,2);
});

test('Claude image-only messages invalidate consent but stay out of a later authorized snapshot',async t=>{
  const {api,write,cli}=await setup(t,'claude-code');
  const turn=content=>({sessionId:session,type:'user',message:{role:'user',content}});
  const image=turn([{type:'image',source:{type:'base64',media_type:'image/png',data:'private'}}]);
  const save=turn('/generate-memory');
  const history=[turn('Question'),save,image];
  write(history);
  assert.equal((await cli('generate-memory')).code,1);
  for (const malformed of [[],[{type:'unknown'}],[{type:'image'},{type:'text',text:null}]]) {
    write([turn('Question'),turn(malformed),save]);
    assert.equal((await cli('generate-memory')).code,1);
  }
  assert.equal(api.requests.length,0);
  write([...history,save]);
  const result=await cli('generate-memory');
  assert.equal(result.code,0,result.stdout);
  assert.deepEqual(api.requests[0].body.turns,[{role:'user',text:'Question'}]);
  assert.doesNotMatch(result.stdout+result.stderr,/private/);
});

test('Claude snapshot ignores tool output, reasoning and previous command markers',async t=>{
  const {api,write,cli}=await setup(t,'claude-code');
  const turn=(role,content)=>({sessionId:session,type:role,message:{role,content}});
  write([turn('user','Hello'),turn('assistant',[{type:'text',text:'Hi'},{type:'thinking',thinking:'hidden'}]),
    turn('user',[{type:'tool_result',content:'secret'}]),turn('user','/generate-memory'),turn('user','One more'),
    turn('user','<command-message>constella:generate-memory</command-message>\n<command-name>/constella:generate-memory</command-name>')]);
  const result=await cli('generate-memory');
  assert.equal(result.code,0,result.stdout);
  assert.deepEqual(api.requests[0].body.turns.map(t=>t.text),['Hello','Hi','One more']);
  assert.deepEqual(api.requests[0].body.places,[]);
});

test('Claude markup must be standalone even after an earlier command', async t=>{
  const {api,write,cli}=await setup(t,'claude-code');
  const turn=content=>({sessionId:session,type:'user',message:{role:'user',content}});
  const marker='<command-name>/constella:generate-memory</command-name>';
  for (const content of [marker+' do not save',marker+'<command-args>cancel</command-args>',
    [{type:'text',text:marker},{type:'image',source:'private'}]]) {
    write([turn('Question'),turn('/generate-memory'),turn(content)]);
    assert.equal((await cli('generate-memory')).code,1);
  }
  assert.equal(api.requests.length,0);
});

test('unverified session, stale command, private key, team injection and symlinks fail closed',async t=>{
  const {api,write,cli,file,env}=await setup(t);
  for (const rows of [
    [start,codex('No command')],
    [start,codex('Old user'),manual,codex('Something else')],
    [start,codex('Do not send '+FAKE_KEY),manual],
    [start,codex('password=fixture_token'),manual],
    [start,codex('x'.repeat(500001)),manual],
    [{type:'session_meta',payload:{id:episode}},codex('Incorrect'),manual]
  ]) {
    write(rows);
    const r=await cli('generate-memory');
    assert.equal(r.code,1);
    assert.doesNotMatch(r.stdout,/SECRET|fixture_token/);
  }
  write([start,codex('Real content'),manual]);
  assert.equal((await cli('generate-memory','--team','t_other')).code,1);
  assert.equal((await cli('generate-memory','--file',file)).code,1);
  fs.renameSync(file,file+'.other');
  fs.symlinkSync(file+'.other',file);
  assert.equal((await cli('generate-memory')).code,1);
  delete env.CODEX_THREAD_ID;
  assert.equal((await cli('generate-memory')).code,1);
  assert.equal(api.requests.length,0);
});

test('share and revoke only the requested episode and team with no transcript',async t=>{
  const {api,cli}=await setup(t);
  const args=['share-memory','--id',episode];
  assert.equal((await cli(...args)).code,1);
  assert.equal((await cli(...args,'--team','team:t_sales')).code,0);
  assert.equal((await cli(...args,'--team','t_sales','--revoke')).code,0);
  assert.deepEqual(api.requests.map(r=>r.url),['share','revoke'].map(action=>'/platform/v1/me/coding-snapshots/'+episode+'/'+action));
  for(const r of api.requests) assert.deepEqual(r.body,{team_id:'t_sales'});
});

test('Claude snapshot attaches verified per-turn edited paths from tool_use inputs only and drops unsafe/multi-repo/post-command edits', async t => {
  const { api, write, cli } = await setup(t, 'claude-code');
  const repoA = makeRepo({ remote: 'https://github.com/fullbloom/api.git', branch: 'main' });
  const repoB = makeRepo({ remote: 'https://github.com/fullbloom/web.git', branch: 'main' });
  t.after(() => { removeDir(repoA.parent); removeDir(repoB.parent); });
  fs.mkdirSync(path.join(repoA.dir, 'core'), { recursive: true });
  fs.mkdirSync(path.join(repoB.dir, 'src'), { recursive: true });

  const row = (role, content, cwd = repoA.dir) => ({ sessionId: session, type: role, cwd, message: { role, content } });
  write([
    row('user', 'Tighten auth commit logic.'),
    // Tool-use-only row + unsafe/outside/secret/read inputs -> only safe repo-relative Edit path survives on the next assistant turn.
    row('assistant', [
      { type: 'tool_use', name: 'Read', input: { file_path: path.join(repoA.dir, 'core/read_only.py') } },
      { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoA.dir, 'core/commit.py'), old_string: 'a', new_string: 'b' } },
      { type: 'tool_use', name: 'Write', input: { file_path: path.join(repoA.dir, '.env'), content: 'X=1' } },
      { type: 'tool_use', name: 'Write', input: { file_path: path.join(repoA.dir, '.git/config'), content: 'x' } },
      { type: 'tool_use', name: 'Edit', input: { file_path: '/tmp/outside-any-repo.py' } },
      { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoA.dir, '../../etc/passwd') } },
    ]),
    // Tool output mentioning another file must never be parsed as an edit.
    row('user', [{ type: 'tool_result', content: `Updated ${path.join(repoA.dir, 'core/from_output.py')}` }]),
    row('assistant', [{ type: 'text', text: 'Updated commit locking to recheck places.' }]),
    // Multi-repo turn (both repoA and repoB edited in same turn) -> ambiguous, drop repo/paths.
    row('user', 'Sync login across api and web.'),
    row('assistant', [
      { type: 'text', text: 'Synced both services.' },
      { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoA.dir, 'core/auth.py') } },
      { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoB.dir, 'src/login.ts') } },
    ]),
    row('user', '/generate-memory'),
    // Post-command edit must never mutate any prefix turn.
    row('assistant', [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoA.dir, 'core/after_command.py') } }]),
  ]);

  const res = await cli('generate-memory', '--repo', 'fullbloom/api', '--repo', 'fullbloom/web');
  assert.equal(res.code, 0, res.stdout);
  const { turns } = api.requests[0].body;
  assert.deepEqual(turns, [
    { role: 'user', text: 'Tighten auth commit logic.' },
    { role: 'assistant', text: 'Updated commit locking to recheck places.', repo: 'fullbloom/api', paths: ['core/commit.py'] },
    { role: 'user', text: 'Sync login across api and web.' },
    { role: 'assistant', text: 'Synced both services.' },
  ]);
});

test('Codex snapshot extracts apply_patch inputs, caps at 50 paths per turn, filters unrequested repos, and ignores tool output', async t => {
  const { api, write, cli } = await setup(t, 'codex');
  const repoA = makeRepo({ remote: 'git@github.com:Fullbloom/API.git', branch: 'main' });
  const repoOther = makeRepo({ remote: 'git@github.com:Private/Other.git', branch: 'main' });
  t.after(() => { removeDir(repoA.parent); removeDir(repoOther.parent); });
  fs.mkdirSync(path.join(repoA.dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoOther.dir, 'src'), { recursive: true });

  const manyPatch = [
    '*** Begin Patch',
    ...Array.from({ length: 62 }, (_, i) => `*** Update File: src/file_${String(i).padStart(2, '0')}.py`),
    '*** Update File: .env.local',
    '*** Update File: certs/private.pem',
    '*** Update File: ../../outside.py',
    '*** End Patch',
  ].join('\n');

  const otherPatch = [
    '*** Begin Patch',
    `*** Update File: ${path.join(repoOther.dir, 'src/secret_repo.py')}`,
    '*** End Patch',
  ].join('\n');

  write([
    { type: 'session_meta', payload: { id: session, cwd: repoA.dir } },
    codex('Refactor all handlers.'),
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: manyPatch } },
    { type: 'response_item', payload: { type: 'function_call_output', output: '*** Update File: src/leaked_from_output.py' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Refactored handlers.' } },
    // Second exchange touches an unrequested repo -> dropped when --repo fullbloom/api is specified.
    codex('Also note another repo.'),
    { type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: JSON.stringify({ patch: otherPatch }) } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Done.' } },
    manual,
  ]);

  const res = await cli('generate-memory', '--repo', 'fullbloom/api');
  assert.equal(res.code, 0, res.stdout);
  const { turns } = api.requests[0].body;
  assert.equal(turns.length, 4);
  assert.equal(turns[1].repo, 'fullbloom/api');
  assert.equal(turns[1].paths.length, 50);
  assert.equal(turns[1].paths[0], 'src/file_00.py');
  assert.equal(turns[1].paths[49], 'src/file_49.py');
  assert.ok(!turns[1].paths.some((p) => p.includes('.env') || p.includes('.pem') || p.includes('outside') || p.includes('leaked_from_output')));
  assert.deepEqual(turns[3], { role: 'assistant', text: 'Done.' });
});

test('Claude attaches text->edit->text to preceding assistant turn, drops rejected edits, and omits paths when --repo is omitted', async t => {
  const { api, write, cli } = await setup(t, 'claude-code');
  const repoA = makeRepo({ remote: 'https://github.com/fullbloom/api.git', branch: 'main' });
  t.after(() => removeDir(repoA.parent));
  fs.mkdirSync(path.join(repoA.dir, 'core'), { recursive: true });

  const row = (role, content) => ({ sessionId: session, type: role, cwd: repoA.dir, message: { role, content } });
  write([
    row('user', 'Update billing and auth.'),
    row('assistant', [{ type: 'text', text: 'First I am updating billing.' }]),
    row('assistant', [
      { type: 'tool_use', id: 'tu_bill', name: 'Edit', input: { file_path: path.join(repoA.dir, 'core/billing.py') } },
      { type: 'tool_use', id: 'tu_refused', name: 'Edit', input: { file_path: path.join(repoA.dir, 'core/refused.py') } },
    ]),
    row('user', [
      { type: 'tool_result', tool_use_id: 'tu_bill', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'tu_refused', is_error: true, content: 'User declined edit' },
    ]),
    row('assistant', [{ type: 'text', text: 'Now auth: sessions expire in 24h.' }]),
    row('assistant', [{ type: 'tool_use', id: 'tu_auth', name: 'Edit', input: { file_path: path.join(repoA.dir, 'core/auth.py') } }]),
    row('user', [{ type: 'tool_result', tool_use_id: 'tu_auth', content: 'ok' }]),
    row('assistant', [{ type: 'text', text: 'All tests pass.' }]),
    row('user', '/generate-memory'),
  ]);

  // With --repo confirmed: billing edit attaches to billing text, auth edit attaches to auth text, refused edit dropped, final turn clean.
  const res = await cli('generate-memory', '--repo', 'fullbloom/api');
  assert.equal(res.code, 0, res.stdout);
  assert.deepEqual(api.requests[0].body.turns, [
    { role: 'user', text: 'Update billing and auth.' },
    { role: 'assistant', text: 'First I am updating billing.', repo: 'fullbloom/api', paths: ['core/billing.py'] },
    { role: 'assistant', text: 'Now auth: sessions expire in 24h.', repo: 'fullbloom/api', paths: ['core/auth.py'] },
    { role: 'assistant', text: 'All tests pass.' },
  ]);

  // Without --repo (general discussion): zero repo/paths attached to any turn.
  const general = await cli('generate-memory');
  assert.equal(general.code, 0, general.stdout);
  assert.deepEqual(api.requests[1].body.turns, [
    { role: 'user', text: 'Update billing and auth.' },
    { role: 'assistant', text: 'First I am updating billing.' },
    { role: 'assistant', text: 'Now auth: sessions expire in 24h.' },
    { role: 'assistant', text: 'All tests pass.' },
  ]);
});

test('Codex 0.179+ FileChange map (completed only) and turn_context.cwd attach verified paths without nested-repo leaks', async t => {
  const { api, write, cli } = await setup(t, 'codex');
  const repoA = makeRepo({ remote: 'https://github.com/fullbloom/api.git', branch: 'main' });
  const repoB = makeRepo({ remote: 'https://github.com/fullbloom/web.git', branch: 'main' });
  t.after(() => { removeDir(repoA.parent); removeDir(repoB.parent); });
  fs.mkdirSync(path.join(repoA.dir, 'core'), { recursive: true });
  fs.mkdirSync(path.join(repoB.dir, 'src'), { recursive: true });

  const fileChange = (id, status, changes) => ({
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: session, item: { id, type: 'FileChange', status, changes } },
  });

  write([
    meta('paginated', 'cli'),
    user('u1', 'Rename commit helper and update web login.'),
    assistant('a1', 'Updated backend commit helper.'),
    fileChange('fc1', 'completed', {
      [path.join(repoA.dir, 'core/old_commit.py')]: { kind: 'update', move_path: path.join(repoA.dir, 'core/commit.py') },
    }),
    // Failed/declined FileChange must not be attached.
    fileChange('fc_bad', 'failed', {
      [path.join(repoA.dir, 'core/never_applied.py')]: { kind: 'update' },
    }),
    // turn_context switches cwd to repoB for relative patch paths.
    { type: 'turn_context', payload: { cwd: repoB.dir } },
    assistant('a2', 'Updated web login client.'),
    { type: 'event_msg', payload: { type: 'patch_apply_begin', thread_id: session, changes: { 'src/login.ts': { update: {} } } } },
    user('cmd', '$constella:generate-memory --repo fullbloom/api --repo fullbloom/web'),
  ]);

  const res = await cli('generate-memory', '--repo', 'fullbloom/api', '--repo', 'fullbloom/web');
  assert.equal(res.code, 0, res.stdout);
  assert.deepEqual(api.requests[0].body.turns, [
    { role: 'user', text: 'Rename commit helper and update web login.' },
    { role: 'assistant', text: 'Updated backend commit helper.', repo: 'fullbloom/api', paths: ['core/old_commit.py', 'core/commit.py'] },
    { role: 'assistant', text: 'Updated web login client.', repo: 'fullbloom/web', paths: ['src/login.ts'] },
  ]);
});
