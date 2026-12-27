import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIcon } from './workbench-icon.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const {version}=JSON.parse(await readFile(join(root,'package.json')));
const build=join(root,'test-results','desktop-build');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const run=(exe,args)=>{
  const result=spawnSync(exe,args,{cwd:root,stdio:'inherit',windowsHide:true});
  if (result.error) throw result.error;
  if (result.status!==0) throw Error(basename(exe)+' exited with '+result.status);
};
if(process.platform!=='win32' || process.arch!=='x64' || !process.argv[2] || !/^\d+\.\d+\.\d+$/.test(version))
  throw Error('On Windows x64 use npm run release:desktop -- <Node.js LICENSE file>');
const verify=process.argv.includes('--test');
const fw=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319');
const cs=join(fw,'csc.exe');
await mkdir(build,{recursive:true});
run(process.execPath,['scripts/build-phone.mjs','--portable',resolve(process.argv[2])]);
const name='Codex-Remote-'+version+'-win-x64';
const zip=join(root,'dist',name+'.zip');
const digest=hash(await readFile(zip));
const info=join(build,'Build.cs'), ico=join(build,'workbench.ico');
await writeFile(ico,makeIcon());
await writeFile(info,[
  'using System.Reflection;',
  '[assembly: AssemblyTitle("Codex 远程工作台")]',
  '[assembly: AssemblyProduct("Codex Remote Workbench")]',
  '[assembly: AssemblyDescription("Codex Web Bridge · Windows 桌面工作台")]',
  '[assembly: AssemblyVersion("'+version+'.0")]',
  '[assembly: AssemblyFileVersion("'+version+'.0")]',
  'namespace Workbench { internal static class Build {',
  ' internal const string Version="'+version+'", Archive="'+name+'", Digest="'+digest+'";',
  '} }',
].join('\n'));
const refs=['System','System.Core','System.Xaml','System.Drawing','System.Windows.Forms','System.Web.Extensions',
  'System.IO.Compression','System.Net.Http','System.Xml','WPF/WindowsBase','WPF/PresentationCore','WPF/PresentationFramework'];
const common=['/nologo','/utf8output','/codepage:65001','/platform:x64','/optimize+','/warn:4','/warnaserror+',
  ...refs.map(ref=>'/reference:'+join(fw,ref+'.dll')),
  '/win32manifest:'+join(root,'desktop','app.manifest'),'/win32icon:'+ico,'/resource:'+zip+',Payload.zip',
  '/resource:'+join(root,'desktop','Workbench.xaml')+',Workbench.xaml',info,
  ...['Engine','Bridge','Workbench','Program'].map(name=>join(root,'desktop',name+'.cs'))];
const file=join(root,'dist','Codex-Workbench-'+version+'-win-x64.exe');
run(cs,['/target:winexe','/main:Workbench.Program','/out:'+file,...common]);
run(file,['--verify']);
const binary=await readFile(file);
const sha256=hash(binary);
await writeFile(file+'.sha256',sha256+'  '+basename(file)+'\n');
console.log(JSON.stringify({file,bytes:binary.length,sha256}));
if(verify) {
  const test=join(build,'DesktopTests.exe');
  run(cs,['/target:exe','/main:Workbench.DesktopTests','/out:'+test,...common,join(root,'test','DesktopTests.cs')]);
  run(test,[build]);
}
