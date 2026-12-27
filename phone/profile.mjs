import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { cleanPath } from '../workspaces.mjs';

// The desktop form travels over a private pipe, never as command-line arguments.
export async function readForm(stream) {
  const chunks = [];
  let total = 0;
  try {
    for await (const piece of stream) {
      total += piece.length;
      if (total > 16384) throw Error();
      chunks.push(piece);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''));
    const fields = ['origin','sshConfig','sshHost','remotePort','workspace'];
    if (!value || Object.keys(value).length !== fields.length ||
        fields.some(field => field === 'remotePort' ? !Number.isInteger(value[field]) :
          typeof value[field] !== 'string' || !value[field] || /[\0\r\n]/.test(value[field])) ||
        !cleanPath(value.sshConfig) || !cleanPath(value.workspace)) throw Error();
    return value;
  } catch {
    throw Error('请检查中转设置。SSH 配置和项目目录需要本机完整路径。');
  }
}

export function saveProfile(path, {origin, sshConfig, sshHost, remotePort, workspace}, replace) {
  const text = JSON.stringify({origin,sshConfig,sshHost,remotePort,workspace},null,2);
  const options = { mode:0o600, flag:'wx' };
  if (!replace) return writeFileSync(path,text,options);
  const pending = path + '.' + randomUUID() + '.tmp';
  writeFileSync(pending,text,options);
  try { renameSync(pending,path); }
  catch (error) {
    try { unlinkSync(pending); } catch {}
    throw error;
  }
}
