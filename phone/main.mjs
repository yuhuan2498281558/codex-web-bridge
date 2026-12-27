import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { makeAgent } from '../agent.mjs';
import { privateFolder } from '../private-dir.mjs';
import { phoneControl } from './control.mjs';
import { phoneServers } from './server.mjs';
import { phoneRelay, probeRelay } from './relay.mjs';
import { directory } from '../workspaces.mjs';
import { resolveCodex } from '../rpc.mjs';
import { readForm, saveProfile } from './profile.mjs';

const localAddress = 'http://127.0.0.1:18746';
const loopback = '127.0.0.1';
const legacy = fileURLToPath(new URL('./relay.local.json', import.meta.url));
const fallback = fileURLToPath(new URL('../../', import.meta.url));
const mode = process.argv[2];

function openPanel() {
  // Only a fixed loopback address is handed to Windows, never command text from a config.
  const child = spawn(join(process.env.SystemRoot,'explorer.exe'), [localAddress],
    {windowsHide:true,stdio:'ignore',detached:true});
  child.on('error', () => console.log('请手动打开', localAddress));
  child.unref();
}

async function alreadyRunning() {
  try {
    const response = await fetch(localAddress + '/device', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(1800),
      headers:{ Origin:localAddress,'Content-Type':'application/json','X-Codex-Phone':'1' },
      body:'{"action":"status"}',
    });
    return response.ok && (await response.json()).bridge === 'codex-phone-v2';
  } catch { return false; }
}

async function setup() {
  const cli = createInterface({input:process.stdin,output:process.stdout});
  const ask = async prompt => (await cli.question(prompt)).trim().replace(/^"|"$/g, '');
  console.log('首次连接 · 使用管理员为这台电脑分配的独立 HTTPS 入口和 SSH 配置。无需输入模型 Key 或私钥。');
  try {
    const origin = await ask('公网 HTTPS 地址（含端口）> ');
    const sshConfig = await ask('本机 OpenSSH 配置文件的完整路径 > ');
    const sshHost = await ask('配置里的 Host 别名 [codex-phone] > ') || 'codex-phone';
    const remotePort = Number(await ask('服务器回环转发端口 [18747] > ') || '18747');
    const workspace = await ask('默认项目目录的完整路径 > ');
    if (!isAbsolute(workspace) || !directory(workspace)) throw Error('请填写存在的项目目录。');
    return {origin,sshConfig,sshHost,remotePort,workspace};
  } finally { cli.close(); }
}

async function main() {
  if (process.platform !== 'win32') throw Error('手机工作台启动器需要 Windows 和 OpenSSH 客户端。');
  if (mode === '--stop') {
    const marker = join(privateFolder(), 'phone-running.txt');
    if (existsSync(marker)) unlinkSync(marker);
    console.log('已通知本机手机工作台退出。');
    return;
  }
  if (mode === '--open' && await alreadyRunning()) {
    console.log('工作台已运行，打开配对页', localAddress);
    return openPanel();
  }
  const bin = join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
  if (!existsSync(bin)) throw Error('请先安装 Windows 可选功能 OpenSSH 客户端。');
  const profile = privateFolder(), saved = join(profile,'phone-relay.json');
  const desktop = ['--desktop','--desktop-check','--configure'].includes(mode);
  const config = !desktop && existsSync(legacy) ? legacy : saved;
  const interactive = mode === '--setup' || (mode === '--open' && !existsSync(config));
  let settings, relay;
  if (mode === '--configure') {
    settings = await readForm(process.stdin);
  } else if (interactive) {
    if (mode === '--setup' && existsSync(legacy)) throw Error('此源码目录已有 phone/relay.local.json，请直接维护该文件。');
    settings = await setup();
  } else {
    try { settings = JSON.parse(readFileSync(config,'utf8').replace(/^\uFEFF/, '')); }
    catch { throw Error('未找到有效的中转配置。请先双击启动工作台，或参考 phone/relay.example.json。'); }
  }
  try {
    relay = phoneRelay(settings, options =>
      execFileSync(bin, options, {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:10000}));
  } catch { throw Error('中转配置不匹配。请核对 HTTPS 主机、SSH 配置路径、Host 别名及转发端口。'); }
  const {address,args} = relay;
  const workspace = settings.workspace || (desktop ? '' : fallback);
  if (!isAbsolute(workspace) || !directory(workspace)) throw Error('默认项目目录不可用，请重新配置。');
  if (mode === '--configure' || interactive || (mode === '--remember' && config === legacy && !existsSync(saved))) {
    const {sshConfig,sshHost,remotePort=18747} = settings;
    saveProfile(saved,{origin:address,sshConfig,sshHost,remotePort,workspace},mode === '--setup' || mode === '--configure');
    console.log('连接配置已保存到当前 Windows 用户的专用目录。');
  }
  if (mode === '--desktop-check') resolveCodex();
  if (mode === '--check' || mode === '--setup' || mode === '--desktop-check' || mode === '--configure') {
    console.log('本机入口与 SSH 配置匹配，未启动服务。');
    return;
  }
  const marker = join(profile, 'phone-running.txt');
  const phone = phoneControl(), agent = makeAgent({
    BRIDGE_MODE:'all', BRIDGE_WORKSPACE:workspace, BRIDGE_SANDBOX:'read-only',
  },{phone});
  let link = 'checking', checkTimer;
  const {admin,gateway,hello} = phoneServers({ agent, phone, address, localAddress,
    deviceFile:join(profile,'phone-device.spki'), linkState:()=>link });
  const instance = randomUUID();
  let tunnel, closed = false, retry;
  function owns() {
    try { return readFileSync(marker,'utf8') === instance; } catch { return false; }
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(retry);
    clearTimeout(checkTimer);
    unwatchFile(marker);
    tunnel?.kill();
    for (const server of [admin,gateway]) { server.close(); server.closeAllConnections(); }
    agent.close();
    if (owns()) unlinkSync(marker);
  }
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
  process.once('exit',close);
  function connect() {
    if (closed || !owns() || !gateway.listening) return close();
    link = 'checking';
    const child = tunnel = spawn(bin,args,{windowsHide:true,stdio:'ignore'});
    async function check() {
      const current = await probeRelay(address, hello().epoch);
      if (closed || child !== tunnel) return;
      if (current !== link) console.log(current === 'online' ? '公网已连至本机。' :
        current === 'mismatch' ? '入口指向另一台电脑，请核对中转配置。' : '等待公网连接…');
      link = current;
      checkTimer = setTimeout(check, link === 'online' ? 60000 : 8000);
    }
    checkTimer = setTimeout(check, 2000);
    child.once('error',()=>console.error('未能启动 OpenSSH。'));
    child.once('close',()=>{
      if (closed) return;
      clearTimeout(checkTimer);
      tunnel = null;
      link = 'offline';
      console.warn('VMR 连接已断开，15 秒后重连。');
      retry = setTimeout(connect,15000);
    });
  }
  try {
    for (const [server,port] of [[admin,18746],[gateway,18747]]) {
      server.listen(port,loopback);
      await once(server,'listening');
    }
    const status = await agent.request({action:'status'});
    const catalog = await agent.request({action:'projects'});
    console.log('Codex',status.version,'· 全部可见项目和目录',catalog.projects.length,'· 初始控制授权为零');
    if (closed) return;
    writeFileSync(marker,instance,{mode:0o600});
    watchFile(marker,{interval:750},()=>{if (!owns()) close()});
    console.log('电脑配对页',localAddress);
    console.log('手机 / Web 入口',address,'· 正在建立到 VMR 的回环转发');
    console.log('保持本窗口运行。按 Ctrl+C 会中止手机工作台发起的任务并关闭入口。');
    connect();
    if (mode === '--open') openPanel();
  } catch (error) {
    close();
    console.error(error.code === 'EADDRINUSE' ? '端口已占用，请检查手机工作台是否已启动。' : '未能启动手机工作台，请检查本机 Codex 与端口。');
    process.exitCode = 1;
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
