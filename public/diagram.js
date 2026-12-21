'use strict';

const { mermaid } = window;
const parentOrigin = location.origin;
if (mermaid && parent !== window) {
  mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', theme: 'neutral', suppressErrorRendering: true,
    htmlLabels: false, flowchart: { useMaxWidth: false }, maxTextSize: 12000, maxEdges: 250,
  });
  window.addEventListener('message', async event => {
    if (event.source !== parent || event.origin !== parentOrigin || event.data?.type !== 'diagram-render') return;
    const { id, source } = event.data;
    if (!Number.isSafeInteger(id) || typeof source !== 'string' || source.length > 12000) return;
    let svg, width;
    const target = document.createElement('div');
    document.body.append(target);
    try {
      const { svg: image } = await mermaid.render('diagram-' + id, source, target);
      const doc = new DOMParser().parseFromString(image, 'image/svg+xml');
      if (doc.documentElement.localName === 'svg') {
        svg = image;
        width = Number(doc.documentElement.getAttribute('viewBox')?.trim().split(/\s+/)[2]);
      }
    } catch {
      // Incomplete or unsupported diagrams stay available as source in the chat.
    } finally {
      target.remove();
    }
    parent.postMessage({ type: 'diagram-result', id, svg, width }, parentOrigin);
  });
  parent.postMessage({ type: 'diagram-ready' }, parentOrigin);
}
