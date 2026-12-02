import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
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
