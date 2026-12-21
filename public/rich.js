'use strict';

const rich = (() => {
  const mathLimit = 6000;
  const diagramLimit = 12000;
  const escaped = (text, at) => {
    let start = at;
    while (start > 0 && text[start - 1] === '\\') start--;
    return (at - start) % 2 !== 0;
  };

  function mathInline(state, silent) {
    const start = state.pos;
    const source = state.src;
    if (source[start] === '$' && source[start - 1] === '$') return false;
    const pair = source.startsWith('\\(', start) ? ['\\(', '\\)']
      : source.startsWith('\\[', start) ? ['\\[', '\\]']
      : source.startsWith('$$', start) ? ['$$', '$$']
      : source[start] === '$' ? ['$', '$'] : null;
    if (!pair) return false;
    const [open, close] = pair;
    if (open === '$' && (!source[start + 1] || /\s/.test(source[start + 1]))) return false;
    const from = start + open.length;
    const stop = Math.min(state.posMax, from + mathLimit);
    for (let i = from; i + close.length <= stop && !/\r|\n/.test(source[i]); i++) {
      if (!source.startsWith(close, i) || escaped(source, i)) continue;
      if (open === '$' && (/\s/.test(source[i - 1]) || source[i - 1] === '$' ||
          /[\d$]/.test(source[i + 1] || ''))) continue;
      if (open === '$$' && source[i + 2] === '$') continue;
      const content = source.slice(from, i).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push('math_inline', 'math', 0);
        token.content = content;
        token.meta = { source: source.slice(start, i + close.length), display: open === '$$' || open === '\\[' };
      }
      state.pos = i + close.length;
      return true;
    }
    return false;
  }

  function mathBlock(state, start, end, silent) {
    const lineAt = line => state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
    if (state.sCount[start] - state.blkIndent >= 4) return false;
    const first = lineAt(start);
    const pair = first.startsWith('$$') && first[2] !== '$' ? ['$$', '$$']
      : first.startsWith('\\[') ? ['\\[', '\\]'] : null;
    if (!pair) return false;
    const [open, close] = pair;
    const chunks = [];
    let length = 0;
    for (let i = start; i < end; i++) {
      if (i > start && !state.isEmpty(i) && state.sCount[i] < state.blkIndent) return false;
      if (i > start && /^(?:\x60{3,}|~{3,})/.test(lineAt(i))) return false;
      const line = (i === start ? first.slice(open.length) : lineAt(i)).trimEnd();
      const closeAt = line.length - close.length;
      const closed = line.endsWith(close) && !escaped(line, closeAt);
      const remaining = closed ? line.slice(0, closeAt) : line;
      length += remaining.length + 1;
      if (length > mathLimit) return false;
      chunks.push(remaining);
      if (!closed) continue;
      const content = chunks.join('\n').trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push('math_block', 'math', 0);
        token.block = true;
        token.map = [start, i + 1];
        token.content = content;
        token.meta = { source: open + chunks.join('\n') + close, display: true };
        state.line = i + 1;
      }
      return true;
    }
    return false;
  }

  function mathRules(md) {
    md.inline.ruler.before('escape', 'math_inline', mathInline);
    md.block.ruler.before('fence', 'math_block', mathBlock,
      { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  }

  function equation(text, { source = text, display = false, block = false } = {}) {
    const node = make(block ? 'div' : 'span', undefined, block ? 'math-block' : 'math-inline');
    if (block) {
      node.tabIndex = 0;
      node.setAttribute('aria-label', '公式，可横向滚动');
    }
    const equation = make('span', undefined, 'math-equation');
    try {
      if (!window.katex || text.length > mathLimit) throw new Error('Formula unavailable');
      window.katex.render(text, equation, {
        displayMode: display, output: 'mathml', trust: false, maxExpand: 300, maxSize: 25, strict: 'ignore',
      });
    } catch {
      equation.classList.add('math-source');
      equation.textContent = source;
    }
    node.append(equation);
    return node;
  }

  // Load Mermaid only when a diagram appears. The sandbox has an opaque origin and no API access.
  let renderer, sequence = 0;
  const jobs = new Map(), cache = new Map();

  window.addEventListener('message', event => {
    if (!renderer || event.source !== renderer.frame.contentWindow || event.origin !== 'null') return;
    if (event.data?.type === 'diagram-ready') renderer.ready();
    if (event.data?.type !== 'diagram-result') return;
    const job = jobs.get(event.data.id);
    if (!job) return;
    jobs.delete(event.data.id);
    const { svg, width } = event.data;
    job(typeof svg === 'string' && svg.startsWith('<svg ') && svg.length <= 500000
      ? { svg, width: Number.isFinite(width) ? Math.max(32, Math.min(2400, Math.ceil(width))) : 600 } : null);
  });

  function getRenderer() {
    if (renderer) return renderer.promise;
    const frame = make('iframe', undefined, 'diagram-renderer');
    frame.title = '流程图渲染';
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = new URL('./diagram.html?v=10', document.baseURI);
    const entry = { frame };
    entry.promise = new Promise(resolve => {
      const timeout = setTimeout(() => {
        frame.remove();
        if (renderer === entry) renderer = undefined;
        resolve(null);
      }, 25000);
      entry.ready = () => { clearTimeout(timeout); resolve(frame); };
    });
    renderer = entry;
    document.body.append(frame);
    return entry.promise;
  }

  function draw(source) {
    if (cache.has(source)) return cache.get(source);
    const pending = (async () => {
      const frame = await getRenderer();
      if (!frame?.contentWindow) {
        cache.delete(source);
        return null;
      }
      return new Promise(resolve => {
        const id = ++sequence;
        const timeout = setTimeout(() => { jobs.delete(id); resolve(null); }, 12000);
        jobs.set(id, value => { clearTimeout(timeout); resolve(value); });
        frame.contentWindow.postMessage({ type: 'diagram-render', source, id }, '*');
      });
    })();
    if (cache.size >= 16) cache.delete(cache.keys().next().value);
    cache.set(source, pending);
    return pending;
  }

  function diagram(source, code) {
    const figure = make('div', undefined, 'diagram');
    const preview = make('div', undefined, 'diagram-preview');
    preview.tabIndex = 0;
    preview.setAttribute('aria-label', '流程图，可横向滚动');
    const caption = make('p', '正在生成图表…', 'diagram-status');
    preview.append(caption);
    const details = make('details', undefined, 'diagram-code');
    details.append(make('summary', '查看 Mermaid 源码'), code);
    figure.append(preview, details);
    queueMicrotask(async () => {
      if (!figure.isConnected) return;
      const result = source.trim() && source.length <= diagramLimit ? await draw(source) : null;
      if (!figure.isConnected) return;
      if (!result) {
        caption.textContent = '暂时无法绘制这张图，可查看源码。';
        return;
      }
      const url = URL.createObjectURL(new Blob([result.svg], { type: 'image/svg+xml' }));
      const img = make('img');
      img.alt = 'Mermaid 图表';
      img.width = result.width;
      img.onload = () => {
        URL.revokeObjectURL(url);
        if (!figure.isConnected) return;
        const panel = $('history'), pinned = panel.contains(figure) && nearLatest(panel);
        preview.replaceChildren(img);
        if (pinned) panel.scrollTop = panel.scrollHeight;
        syncLatestButton();
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        caption.textContent = '暂时无法显示这张图，可查看源码。';
      };
      img.src = url;
    });
    return figure;
  }

  return { mathRules, equation, diagram };
})();
