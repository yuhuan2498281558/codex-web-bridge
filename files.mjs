import { spawn } from 'node:child_process';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { bad } from './http.mjs';
import { contains } from './workspaces.mjs';

export const maxDownloadBytes = 64 * 1024 * 1024;
const sensitive = /^(?:\.|id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])|(?:auth|credentials?|secrets?|tokens?)(?:$|[._-]))|\.(?:env|pem|key|p12|pfx|kdbx)$/i;

// Open each component relative to an already opened directory. Refuse links even if
// a file or its containing directory changes between checking the path and opening it.
const openGuarded = String.raw`
import os, stat, sys

def send_status(value):
    sys.stdout.buffer.write((str(value) + "\n").encode("ascii"))
    sys.stdout.buffer.flush()

def open_directory(parent, name):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)

root, path, limit = sys.argv[1:]
parts = path.split("/")
try:
    directory = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    for part in [x for x in root.split("/") if x] + parts[:-1]:
        older = directory
        directory = open_directory(older, part)
        os.close(older)
    file = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    os.close(directory)
    info = os.fstat(file)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        send_status("blocked")
        sys.exit(0)
    if info.st_size > int(limit):
        send_status("large")
        sys.exit(0)
except FileNotFoundError:
    send_status("missing")
    sys.exit(0)
except OSError:
    send_status("blocked")
    sys.exit(0)

send_status(info.st_size)
remaining = info.st_size
while remaining:
    data = os.read(file, min(remaining, 65536))
    if not data:
        break
    sys.stdout.buffer.write(data)
    remaining -= len(data)
`;

export async function projectDownload(root, cwd, path) {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > 4096 || /[\u0000-\u001f\u007f]/.test(path)) {
    throw bad(400, '文件链接无效');
  }
  const target = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  const rest = relative(root, target);
  if (!contains(root, target) || !rest || rest.split(sep).some(part => sensitive.test(part))) {
    throw bad(403, '只能下载当前对话项目里的普通文件。');
  }

  const child = spawn('/usr/bin/python3', ['-I', '-c', openGuarded, root, rest, String(maxDownloadBytes)], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.on('error', () => {});
  const iterator = child.stdout[Symbol.asyncIterator]();
  const close = () => {
    child.stdout.destroy();
    child.kill();
  };
  const timeout = setTimeout(close, 5000);
  timeout.unref();
  try {
    const { value, done } = await iterator.next();
    const newline = done ? -1 : value.indexOf(10);
    const status = newline < 0 ? '' : value.subarray(0, newline).toString();
    if (status === 'missing') throw bad(404, 'Mac 上的文件已移动、删除或还未生成。');
    if (status === 'blocked') throw bad(403, '文件不可下载：可能是目录、符号链接或没有读取权限。');
    if (status === 'large') throw bad(413, '此文件超过网页下载上限（64 MB）。');
    const size = Number(status);
    if (!/^\d+$/.test(status) || !Number.isSafeInteger(size) || size > maxDownloadBytes) {
      throw bad(502, '暂时无法从 Mac 读取文件。');
    }
    const first = value.subarray(newline + 1);
    const stream = Readable.from((async function* () {
      try {
        if (first.length) yield first;
        for (let next; !(next = await iterator.next()).done;) yield next.value;
      } finally { close(); }
    })());
    return { size, name: basename(target), stream, close };
  } catch (error) {
    close();
    if (error.status) throw error;
    throw bad(502, '暂时无法从 Mac 读取文件。');
  } finally {
    clearTimeout(timeout);
  }
}

export function attachment(name) {
  const value = encodeURIComponent(name).replace(/[!'()*]/g,
    char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return "attachment; filename=\"download\"; filename*=UTF-8''" + value;
}
