import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const {version} = JSON.parse(await read('package.json'));
const portable = process.argv[2] === '--portable';
if (process.argv[2] && !portable) throw Error('Use --portable <Node.js LICENSE> or no arguments.');
const name = 'Codex-Remote-' + version + (portable ? '-win-x64' : '-requires-node');
const file = new URL('dist/' + name + '.zip', root);
const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers:false });
const manifest = new Map();
async function add(path, bytes) {
  if (manifest.has(path) || path.includes('..') || path.startsWith('/') ||
      /(?:\\|:|\.local\.|\.spki|\.sqlite|\.pem|\.env|\.log|node_modules|ssh_config$|\.key$)/i.test(path))
    throw Error('Disallowed package file: ' + path);
  manifest.set(path,hash(bytes));
  await zip.add(name + '/' + path, new Uint8ArrayReader(bytes), {level:6});
}

// Use an explicit manifest. Never copy the source tree or the user's configuration.
const files = [
  'LICENSE','agent.mjs','files.mjs','http.mjs','local-server.mjs','private-dir.mjs','rpc.mjs','web-common.mjs','workspaces.mjs',
  ...['admin.html','admin.js','attachments.js','attachments.mjs','control.mjs','device.js','devices.mjs','frames.mjs',
    'main.mjs','output-ui.js','outputs.mjs','panel.html','phone.css','phone.js','profile.mjs','relay.mjs','server.mjs','viewer.html',
    'uqr.mjs','uqr.LICENSE.txt','relay.example.json','ssh_config.example','haproxy.cfg.example'].map(n=>'phone/'+n),
  ...['index.html','app.js','style.css','icon.svg','rich.js','diagram.html','diagram.js','markdown-it.min.js',
    'markdown-it.LICENSE.txt','katex.min.js','katex.LICENSE.txt','mermaid.min.js','mermaid.LICENSE.txt'].map(n=>'public/'+n),
  ...['phone.test.mjs','phone-outputs.test.mjs','phone-stream.test.mjs','phone-cost.mjs'].map(n=>'test/'+n),
];
// Pin the UMD browser parser's module format even if extracted below a type=module repository.
await add('app/package.json',Buffer.from(JSON.stringify({name:'codex-remote',private:true,version,type:'commonjs'})+'\n'));
for (const path of files) {
  let bytes = await read(path);
  if (path==='public/index.html') bytes = Buffer.from(bytes.toString().replace(/<!-- private-only -->[\s\S]*?<!-- \/private-only -->/g, ''));
  await add('app/' + path, bytes);
}
if (portable) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !process.argv[3])
    throw Error('Portable builds require a Windows x64 Node.js runtime and matching license.');
  const runtime = await readFile(process.execPath), license = await readFile(process.argv[3]);
  // Pinned OpenJS-signed Windows x64 binary and upstream LICENSE for the same release.
  if (process.version !== 'v22.21.0' ||
      hash(runtime) !== '47cd67453da180a39cdf5daedb89862667b8e627e60c116607874633450cd30d' ||
      hash(license) !== 'e991d81497a85bb24fc6bffae0a3637a6accd6c6bc5ce1f2c5698bd555cf9d49')
    throw Error('Unexpected Node runtime or license. Verify the publisher and version before updating the pins.');
  await add('runtime/node.exe',runtime);
  await add('runtime/LICENSE.txt',license);
}
const runtime = portable ? '"%~dp0runtime\\node.exe"' : 'node.exe';
for (const [filename, arg] of [['启动工作台','--open'],['停止工作台','--stop'],['配置中转','--setup']]) {
  const lines = ['@echo off','setlocal','chcp 65001 >nul','cd /d "%~dp0"',
    runtime + ' "app\\phone\\main.mjs" ' + arg, 'set "result=%errorlevel%"',
    arg === '--open' ? 'if not "%result%"=="0" pause' : 'pause', 'exit /b %result%', ''];
  await add(filename + '.cmd',Buffer.from(lines.join('\r\n')));
}
const requirements = portable ? '已内置 Node.js 22.21.0 x64 和网页资源，无需运行 npm。' :
  '请先安装 Node.js 22.15 或以上版本，网页资源已内置，无需运行 npm。';
await add('使用说明.txt',Buffer.from('\uFEFF' + (await read('phone/portable.txt')).toString()
  .replace('{{RUNTIME}}',requirements).replace(/\r?\n/g,'\r\n')));
const sums = [...manifest].map(([path,digest])=>digest + '  ' + path).join('\n') + '\n';
await add('SHA256SUMS.txt', Buffer.from(sums));
const data = await zip.close();
const reader = new ZipReader(new Uint8ArrayReader(data),{useWebWorkers:false});
const entries = await reader.getEntries();
for (const entry of entries) {
  const path = entry.filename.slice(name.length+1);
  if (!entry.filename.startsWith(name+'/') || !manifest.has(path) ||
      hash(await entry.getData(new Uint8ArrayWriter(),{checkSignature:true})) !== manifest.get(path))
    throw Error('Unexpected package entry or digest mismatch: '+path);
  manifest.delete(path);
}
if (manifest.size) throw Error('Incomplete package.');
await reader.close();
await mkdir(new URL('dist/',root),{recursive:true});
await writeFile(file,data);
await writeFile(new URL(file.href+'.sha256'),hash(data)+'  '+name+'.zip\n');
console.log(JSON.stringify({file:fileURLToPath(file),entries:entries.length,bytes:data.length,sha256:hash(data)}));
