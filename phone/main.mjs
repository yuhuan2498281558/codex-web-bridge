import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { makeAgent } from '../agent.mjs';
import { privateFolder } from '../private-dir.mjs';
import { phoneControl } from './control.mjs';
import { phoneServers } from './server.mjs';
import { phoneRelay } from './relay.mjs';

const localAddress = 'http://127.0.0.1:18746';
const loopback = '127.0.0.1';
const workspace = fileURLToPath(new URL('../../', import.meta.url));

async function main() {
  if (process.platform !== 'win32') throw Error('手机工作台启动器需要 Windows 和 OpenSSH 客户端。');
  if (process.argv[2] === '--stop') {
    const marker = join(privateFolder(), 'phone-running.txt');
    if (existsSync(marker)) unlinkSync(marker);
    console.log('已通知本机手机工作台退出。');
    return;
  }
  const bin = join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
  let settings;
  try {
    settings = JSON.parse(readFileSync(new URL('./relay.local.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw Error('请参考 phone/relay.example.json 配置本机的 phone/relay.local.json。');
  }
  const { address, args } = phoneRelay(settings, options =>
    execFileSync(bin, options, {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}));
  if (process.argv[2] === '--check') {
    console.log('本机手机入口与 SSH 配置匹配，未启动服务。');
    return;
  }
  const profile = privateFolder();
  const marker = join(profile, 'phone-running.txt');
  const phone = phoneControl(), agent = makeAgent({
    BRIDGE_MODE:'all', BRIDGE_WORKSPACE:workspace, BRIDGE_SANDBOX:'read-only',
  },{phone});
  const {admin,gateway} = phoneServers({ agent, phone, address, localAddress,
    deviceFile:join(profile,'phone-device.spki') });
  const instance = randomUUID();
  let tunnel, closed = false, retry;
  function owns() {
    try { return readFileSync(marker,'utf8') === instance; } catch { return false; }
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(retry);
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
    const child = tunnel = spawn(bin,args,{windowsHide:true,stdio:'ignore'});
    child.once('error',()=>console.error('未能启动 OpenSSH。'));
    child.once('close',()=>{
      if (closed) return;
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
    console.log('手机入口',address,'· 正在建立到 VMR 的回环转发');
    console.log('保持本窗口运行。按 Ctrl+C 会中止手机工作台发起的任务并关闭入口。');
    connect();
  } catch (error) {
    close();
    console.error(error.code === 'EADDRINUSE' ? '端口已占用，请检查手机工作台是否已启动。' : '未能启动手机工作台，请检查本机 Codex 与端口。');
    process.exitCode = 1;
  }
}
await main();
