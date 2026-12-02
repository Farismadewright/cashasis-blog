import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';

const SID='11111111-1111-4111-8111-111111111111';
const CONTACT='AbcdEFghij1234567890';
const TOKEN='ghl-private-token';

function post(c=CONTACT,e='milestone_50'){
  return new Request('https://www.cashasis.com/watch/',{method:'POST',headers:{origin:'https://www.cashasis.com','content-type':'application/json','user-agent':'Mozilla/5.0','x-forwarded-for':'203.0.113.9'},body:JSON.stringify({sid:SID,c,e,v:'16x9',dur:120,pos:80,secs:60,cov:50})});
}
function load({env:extra={},ingest,ghl}={}){
  const env={SUPABASE_URL:'https://db.example.co',SUPABASE_SERVICE_ROLE_KEY:'service-role-key',...extra};
  const calls=[];const logs=[];let timeoutMs=0;let handler;
  const src=stripTypeScriptTypes(fs.readFileSync('supabase/functions/watch-track/index.ts','utf8'),{mode:'strip'});
  const sandbox={
    Deno:{env:{get:k=>env[k]},serve:h=>{handler=h;}},
    fetch:async(url,opt={})=>{
      const u=String(url);calls.push({url:u,opt});
      if(u.includes('leadconnectorhq.com')){
        if(ghl==='throw')throw new Error(`bearer ${env.WATCH_GHL_TOKEN} failed`);
        if(ghl==='status')return new Response('nope',{status:401});
        return new Response('{}',{status:200});
      }
      return Response.json(ingest??{ok:true,is_test:false,is_bot:false,new_milestones:['milestone_50']});
    },
    console:{error:(...a)=>logs.push(a.map(String).join(' '))},
    crypto,Response,Request,TextEncoder,Uint8Array,
    AbortSignal:{timeout(ms){timeoutMs=ms;return AbortSignal.timeout(ms);}},
  };
  vm.createContext(sandbox);
  vm.runInContext(src,sandbox,{filename:'watch-track/index.ts'});
  const ghlCalls=()=>calls.filter(c=>c.url.startsWith('https://services.leadconnectorhq.com/'));
  return {handler,calls,logs,ghlCalls,timeoutMs:()=>timeoutMs};
}

test('watch page loads the tracker once and the tracker parses',()=>{
  const html=fs.readFileSync('public/watch/index.html','utf8');
  assert.equal((html.match(/src="\/watch\/track\.js"/g)||[]).length,1);
  new vm.Script(fs.readFileSync('public/watch/track.js','utf8'),{filename:'track.js'});
});
test('tracker only sends the contact id, session id and playback numbers',()=>{
  const js=fs.readFileSync('public/watch/track.js','utf8');
  assert(js.includes("sid: sid, c: c, e: e"));
  for(const bad of ['localStorage','document.cookie','email','phone','full_name'])assert(!js.includes(bad),bad);
});
test('watch tables have RLS on and ingest is service-role only',()=>{
  const sql=fs.readFileSync('supabase/migrations/20261202120000_watch_vsl_tracking.sql','utf8');
  assert(/ai_watch_sessions\s+enable row level security/.test(sql));
  assert(/ai_watch_events\s+enable row level security/.test(sql));
  assert(/revoke all on function public\.ai_watch_ingest\(jsonb\) from public, anon, authenticated/.test(sql));
  assert(/grant execute on function public\.ai_watch_ingest\(jsonb\) to service_role/.test(sql));
});

test('a new 50 or 100 milestone posts the GHL contact tag',async()=>{
  const src=fs.readFileSync('supabase/functions/watch-track/index.ts','utf8');
  assert.equal(src.includes('WATCH_GHL_WEBHOOK_URL'),false);
  for(const [milestone,tag] of [['milestone_50','watched-vsl-50'],['milestone_100','watched-vsl-100']]){
    const {handler,ghlCalls,timeoutMs}=load({env:{WATCH_GHL_SYNC:'on',WATCH_GHL_TOKEN:TOKEN},ingest:{ok:true,is_test:false,is_bot:false,new_milestones:[milestone]}});
    const res=await handler(post(CONTACT,milestone));
    assert.equal(res.status,200);
    assert.equal(await res.text(),'{"ok":true}');
    const [call]=ghlCalls();
    assert.equal(ghlCalls().length,1);
    assert.equal(call.url,`https://services.leadconnectorhq.com/contacts/${CONTACT}/tags`);
    assert.equal(call.opt.method,'POST');
    assert.deepEqual({...call.opt.headers},{Authorization:`Bearer ${TOKEN}`,Version:'2021-07-28','Content-Type':'application/json',Accept:'application/json'});
    assert.equal(call.opt.body,JSON.stringify({tags:[tag]}));
    assert.ok(timeoutMs()>0&&timeoutMs()<=3000);
  }
});

test('GHL is not called when sync is off or the token is missing',async()=>{
  for(const env of [{},{WATCH_GHL_SYNC:'off',WATCH_GHL_TOKEN:TOKEN},{WATCH_GHL_SYNC:'on'},{WATCH_GHL_SYNC:'on',WATCH_GHL_TOKEN:''}]){
    const {handler,calls,ghlCalls}=load({env});
    const res=await handler(post());
    assert.equal(res.status,200);
    assert.equal(ghlCalls().length,0);
    assert.equal(calls.length,1);
  }
});

test('GHL is not called for a malformed contact id',async()=>{
  const src=fs.readFileSync('supabase/functions/watch-track/index.ts','utf8');
  assert.match(src,/const GHL_CONTACT_RE = \/\^\[A-Za-z0-9\]\{10,30\}\$\/;/);
  const bad=['short','bad id!','abc-defghij1234','a'.repeat(31),'test-abc123'];
  for(const c of bad){
    const {handler,calls,ghlCalls}=load({env:{WATCH_GHL_SYNC:'on',WATCH_GHL_TOKEN:TOKEN},ingest:{ok:true,is_test:false,is_bot:false,new_milestones:['milestone_50']}});
    const res=await handler(post(c));
    assert.equal(ghlCalls().length,0,c);
    if(!/^[A-Za-z0-9]{16,28}$/.test(c)&&!/^test-[A-Za-z0-9]{1,12}$/.test(c))assert.equal(calls.length,0,c);
    else assert.equal(res.status,200);
  }
  const {handler,ghlCalls}=load({env:{WATCH_GHL_SYNC:'on',WATCH_GHL_TOKEN:TOKEN},ingest:{ok:true,is_test:false,is_bot:false,new_milestones:['milestone_25']}});
  await handler(post());
  assert.equal(ghlCalls().length,0);
});

test('a GHL failure is logged without the token and the beacon still succeeds',async()=>{
  for(const ghl of ['throw','status']){
    const {handler,logs}=load({env:{WATCH_GHL_SYNC:'on',WATCH_GHL_TOKEN:TOKEN},ghl});
    const res=await handler(post());
    assert.equal(res.status,200);
    assert.equal(await res.text(),'{"ok":true}');
    const text=logs.join('\n');
    assert.match(text,/ghl tag sync failed/);
    assert.equal(text.includes(TOKEN),false);
    if(ghl==='status')assert.match(text,/401/);
  }
});
