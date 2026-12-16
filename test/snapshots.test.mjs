import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { CLI, cleanEnv, fakeApi, FAKE_KEY, removeDir, run, tempDir } from './helpers.mjs';

const session = '01987654-bbbb-cccc-dddd-eeeeeeeeeeee';
const episode = '01234567-8888-9000-abcd-123456789abc';
const codex = message => ({type:'event_msg', payload:{type:'user_message',message}});
const start = {type:'session_meta', payload:{id:session}};
const manual = codex('[$constella:generate-memory](/installed/skills/generate-memory/SKILL.md)');

async function setup(t, agent='codex') {
  const home = tempDir();
  const file = agent === 'codex'
    ? path.join(home,'sessions','2026','12','16','rollout-2026-12-16T10-00-00-'+session+'.jsonl')
    : path.join(home,'projects','-tmp-sandbox',session+'.jsonl');
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const api = await fakeApi(req => ({status:200,body:req.url.endsWith('/coding-snapshots')
    ? {episode_id:episode,status:'queued',turn_count:req.body.turns.length,scope:'me'}
    : {episode_id:episode,status:req.url.endsWith('/share')?'shared':'revoked',team_id:req.body.team_id}}));
  const env = cleanEnv({HOME:home, CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,CONSTELLA_API_URL:api.url, CONSTELLA_API_KEY:FAKE_KEY,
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
