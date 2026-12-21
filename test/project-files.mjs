import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachment, projectDownload } from '../files.mjs';

const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-download-')));
try {
  const output = join(root, 'outputs');
  const path = join(output, '测试稿.txt');
  const input = Buffer.from('合成的项目文件\n');
  await mkdir(output);
  await writeFile(path, input);
  await writeFile(join(root, '.env'), 'synthetic settings');
  await symlink(path, join(root, 'alias.txt'));
  await symlink(output, join(root, 'alias-dir'));
  const file = await projectDownload(root, output, '测试稿.txt');
  const chunks = [];
  for await (const chunk of file.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), input);
  assert.equal(file.size, input.length);
  assert.equal(file.name, '测试稿.txt');
  assert.ok(attachment(file.name).endsWith(encodeURIComponent(file.name)));
  for (const rejected of ['../unshared.txt', '.env', 'alias.txt', 'alias-dir/测试稿.txt', 'outputs']) {
    await assert.rejects(projectDownload(root, root, rejected), { status: 403 });
  }
  await assert.rejects(projectDownload(root, root, 'missing.txt'), { status: 404 });
  await link(path, join(root, 'hardlink.txt'));
  await assert.rejects(projectDownload(root, root, 'hardlink.txt'), { status: 403 });
  console.log('Project file bytes and name passed; out-of-project, sensitive and linked files were rejected.');
} finally {
  await rm(root, { recursive: true, force: true });
}
