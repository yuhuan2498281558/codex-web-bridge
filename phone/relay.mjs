import { isAbsolute } from 'node:path';
import { trustedOrigin } from '../http.mjs';

// Inspect the resolved OpenSSH settings before starting the one permitted tunnel.
export function phoneRelay({ origin, sshConfig, sshHost, remotePort = 18747 }, inspect) {
  const site = trustedOrigin(origin);
  if (site.protocol !== 'https:' || typeof sshConfig !== 'string' || !isAbsolute(sshConfig) ||
      typeof sshHost !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(sshHost) ||
      !Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535 || remotePort === 18746) {
    throw Error('请在手机配置中填写 HTTPS 地址、SSH 配置绝对路径和主机别名。');
  }
  const flags = ['-F',sshConfig,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
    '-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-o','ConnectTimeout=10',
    '-o','ForwardAgent=no','-o','ControlMaster=no','-o','PermitLocalCommand=no','-o','ForwardX11=no'];
  const config = inspect(['-G',...flags,sshHost]);
  const host = /^hostname ([^\s]+)\r?$/m.exec(config)?.[1];
  if (host?.toLowerCase() !== site.hostname ||
      /^(localforward|remoteforward|dynamicforward|proxycommand|proxyjump|remotecommand|controlpath) /m.test(config)) {
    throw Error('VMR 目标或转发配置不符。');
  }
  return { address: site.origin, args: ['-NT',...flags,'-R','127.0.0.1:' + remotePort + ':127.0.0.1:18747',sshHost] };
}

export async function probeRelay(origin, epoch, request = fetch) {
  try {
    const response = await request(origin + '/hello', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type':'application/json', Origin:origin, 'X-Codex-Phone':'1' }, body:'{}',
    });
    if (!response.ok) { await response.body?.cancel(); return 'offline'; }
    return (await response.json()).epoch === epoch ? 'online' : 'mismatch';
  } catch { return 'offline'; }
}
