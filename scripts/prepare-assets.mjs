import { copyFile } from 'node:fs/promises';

// Serve official browser bundles locally. Never send conversation data to a CDN.
for (const name of ['katex', 'markdown-it', 'mermaid']) {
  const root = new URL('../node_modules/' + name + '/', import.meta.url);
  const output = new URL('../public/', import.meta.url);
  await copyFile(new URL('dist/' + name + '.min.js', root), new URL(name + '.min.js', output));
  await copyFile(new URL('LICENSE', root), new URL(name + '.LICENSE.txt', output));
}
const zip = new URL('../node_modules/@zip.js/zip.js/', import.meta.url);
await copyFile(new URL('dist/zip-native.min.js', zip), new URL('../public/zip.min.js', import.meta.url));
await copyFile(new URL('LICENSE', zip), new URL('../public/zip.LICENSE.txt', import.meta.url));
const uqr = new URL('../node_modules/uqr/', import.meta.url);
await copyFile(new URL('dist/index.mjs', uqr), new URL('../phone/uqr.mjs', import.meta.url));
await copyFile(new URL('LICENSE', uqr), new URL('../phone/uqr.LICENSE.txt', import.meta.url));
