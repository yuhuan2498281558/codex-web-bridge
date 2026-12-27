import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readForm, saveProfile } from '../phone/profile.mjs';

test('desktop form accepts the five connection settings from a private UTF-8 pipe only', async () => {
  const value = { origin:'https://phone.example.com:35445', sshConfig:join(tmpdir(),'示例 目录','host.conf'),
    sshHost:'codex-phone', remotePort:18747,workspace:process.cwd() };
  const asBytes = v => [Buffer.from(JSON.stringify(v))];
  const bytes = asBytes(value)[0];
  assert.deepEqual(await readForm([bytes.subarray(0,26),bytes.subarray(26)]),value);
  for (const bad of [{remotePort:1.5},{sshConfig:'relative'},{workspace:''},{sshHost:'a\nb'},
    {sshConfig:null},{other:'not a connection setting'},{origin:'x'.repeat(16385)}]) {
    await assert.rejects(readForm(asBytes({...value,...bad})));
  }
});
test('settings replacement persists only public connection parameters and paths',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'profile-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'settings.json');
  const config={origin:'https://example.com',sshHost:'phone',sshConfig:'file',workspace:'dir',remotePort:12345};
  saveProfile(path,{...config,extra:'must not persist'},false);
  assert.throws(()=>saveProfile(path,config,false));
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),config);
  config.remotePort++;
  saveProfile(path,config,true);
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),config);
  assert.deepEqual(await readdir(dir),['settings.json']);
});
