import {test} from 'node:test';
import assert from 'node:assert/strict';
import {link,mkdtemp,rm,utimes,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {phoneOutputs} from '../phone/outputs.mjs';
import {directory} from '../workspaces.mjs';

test('phone outputs are bound to completed assistant links, directory, thread and generation time',async t=>{
  const cwd=await mkdtemp(join(directory(process.cwd()),'phone-outputs-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const outputs=phoneOutputs(), thread={id:'thread',cwd}, file=join(cwd,'结果.html');
  const item={id:'reply',type:'agentMessage',text:
    '[查看](结果.html) ![图片](preview.png) [其他](../other.html) [隐藏](.secret.txt) [保密](credentials.txt) [外部](https://example.org/file.html)'};
  const other={...item,type:'userMessage'}, comment={...item,phase:'commentary'}, running={...item};
  await writeFile(file,'示例');
  const now=Math.floor(Date.now()/1000);
  const turn={id:'turn',startedAt:now-2,completedAt:now,status:'completed',items:[item,other,comment]};
  outputs.index(thread,[turn,{...turn,status:'inProgress',items:[running]}]);
  for (const ignored of [other,comment,running]) assert.equal(ignored.outputs,undefined);
  assert.deepEqual(item.outputs.map(f=>f.name),['结果.html','preview.png']);
  const key=item.outputs[0].key;
  assert.equal((await outputs.read(thread,key)).bytes.toString(),'示例');
  await assert.rejects(outputs.read({...thread,id:'other'},key),{status:403});
  await assert.rejects(outputs.read(thread,file),{status:403});
  await assert.rejects(outputs.read(thread,item.outputs[1].key),{status:404});
  await utimes(file,now,now-30);
  await assert.rejects(outputs.read(thread,key),{status:403});
  await utimes(file,now,now+30);
  await assert.rejects(outputs.read(thread,key),{status:403});
  await utimes(file,now,now);
  await link(file,join(cwd,'other.html'));
  await assert.rejects(outputs.read(thread,key),{status:403});
  outputs.clear();
  await assert.rejects(outputs.read(thread,key),{status:403});
});
