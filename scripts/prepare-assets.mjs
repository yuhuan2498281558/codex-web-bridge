import { copyFile } from 'node:fs/promises';

// Serve official browser bundles locally. Never send conversation data to a CDN.
for (const name of ['katex', 'markdown-it', 'mermaid']) {
  const root = new URL('../node_modules/' + name + '/', import.meta.url);
  const output = new URL('../public/', import.meta.url);
  await copyFile(new URL('dist/' + name + '.min.js', root), new URL(name + '.min.js', output));
  await copyFile(new URL('LICENSE', root), new URL(name + '.LICENSE.txt', output));
}
