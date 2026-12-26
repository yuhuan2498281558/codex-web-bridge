import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { directory, samePath } from './workspaces.mjs';

export function privateFolder() {
  const win = process.platform === 'win32';
  const base = directory(win ? process.env.LOCALAPPDATA : homedir());
  if (!base) throw new Error('无法定位当前用户的私有配置目录。');
  const folder = join(base, win ? 'CodexWebBridge' : '.codex-web-bridge');
  if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
  if (lstatSync(folder).isSymbolicLink() || !samePath(directory(folder), folder)) {
    throw new Error('桥接数据目录不能是链接。');
  }
  if (win) {
    const system = join(process.env.SystemRoot, 'System32');
    const options = { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
    const sid = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
      .match(/S-1-[0-9-]+/i)?.[0];
    if (!sid) throw new Error('无法确认运行桥接的 Windows 用户。');
    // No inherited project-wide ACL on the pairing file. Touch this app's directory only.
    execFileSync(join(system, 'icacls.exe'), [folder, '/inheritance:r', '/grant:r',
      '*' + sid + ':(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], options);
  } else if ((statSync(folder).mode & 0o077) || statSync(folder).uid !== process.getuid()) {
    throw new Error('请将用户主目录中 .codex-web-bridge 的权限设为 700。');
  }
  return folder;
}
