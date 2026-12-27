'use strict';
window.handset = (() => {
  const el = id => document.getElementById(id);
  const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const status = message => { el('pair-status').textContent = message; };
  const post = (path, data, signal) => fetch(path, { method: 'POST', credentials: 'omit', cache: 'no-store',
    signal, headers: { 'Content-Type':'application/json', 'X-Codex-Phone':'1' }, body: JSON.stringify(data) });
  async function json(response) {
    const result = await response.json().catch(() => { throw Error('电脑暂未连接，请稍后重试。'); });
    if (!response.ok) throw Object.assign(Error(result.error || '连接失败。'), { code: result.code, status: response.status });
    return result;
  }
  let db, key, epoch, offset;
  function store(value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('devices', value ? 'readwrite' : 'readonly');
      const devices = tx.objectStore('devices');
      const req = value ? devices.put(value, 'pc') : devices.get('pc');
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(Error('请允许本网站使用本机存储。'));
    });
  }
  async function describe(file) {
    try {
      const hash = await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
      const sha256 = Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
      return {name:file.name,size:file.size,sha256};
    } catch {
      throw Object.assign(Error('无法读取附件，请移除后重新选择。'),{code:'attachment_read'});
    }
  }
  async function signed(path, data, signal) {
    const files=data?.attachments;
    if (files) data={...data,attachments:await Promise.all(files.map(describe))};
    const payload = JSON.stringify({ origin: location.origin, epoch, time: Date.now() + offset, nonce: crypto.randomUUID(), path, data,
      ...(path.endsWith('/live') && { stream: 'delta-v1' }) });
    const signature = await crypto.subtle.sign({ name:'ECDSA', hash:'SHA-256' }, key.privateKey, new TextEncoder().encode(payload));
    const envelope={payload,signature:encode(signature)};
    const response = files ? await fetch('/rpc',{method:'POST',credentials:'omit',cache:'no-store',signal,
      headers:{'Content-Type':'application/octet-stream','X-Codex-Phone':'1'},
      body:new Blob([JSON.stringify(envelope)+'\n',...files],{type:'application/octet-stream'})}) :
      await post('/rpc',envelope,signal);
    if (response.status === 401 && path !== 'check') {
      location.replace(location.pathname);
      throw Error('设备认证已失效。');
    }
    return response;
  }
  async function api(path, data, signal) {
    try { return await json(await signed(path, data, signal)); }
    catch (error) {
      if (error.name === 'AbortError' || error.status || error.code==='attachment_read') throw error;
      throw Error(data ? '连接中断，请先核对对话和待发状态，避免重复提交。' : '连接中断，请检查电脑和网络。');
    }
  }
  async function isPaired() {
    if (!key) return false;
    try { await api('check'); }
    catch (error) { if (error.status === 401) return false; throw error; }
    return true;
  }
  const ready = new Promise(resolve => {
    async function boot() {
      if (!window.isSecureContext || !crypto.subtle || !window.indexedDB) throw Error('请使用支持安全存储的浏览器，通过 HTTPS 打开。');
      const hello = await json(await post('/hello', {}));
      epoch = hello.epoch;
      offset = hello.now - Date.now();
      db = await new Promise((ok, fail) => {
        const req = indexedDB.open('codex-phone-v1',1);
        req.onupgradeneeded = () => req.result.createObjectStore('devices');
        req.onsuccess = () => ok(req.result);
        req.onerror = () => fail(Error('请使用普通浏览窗口并开启网站存储。'));
      });
      key = await store();
      if (await isPaired()) return resolve();
      el('pair-page').classList.remove('checking');
      el('pair-next').disabled = false;
      status('请使用常用浏览器，清除网站数据后需重新配对。');
      el('pair-form').onsubmit = async event => {
        event.preventDefault();
        el('pair-next').disabled = true;
        try {
          if (!key) {
            const pair = await crypto.subtle.generateKey({ name:'ECDSA', namedCurve:'P-256' }, false, ['sign','verify']);
            await store(pair);
            key = await store();
          }
          const spki = encode(await crypto.subtle.exportKey('spki',key.publicKey));
          const code = el('pair-code').value.replace(/\s/g,'');
          const { pending } = await json(await post('/pair', { code, spki }));
          el('pair-code').value = '';
          el('pair-code').hidden = el('pair-next').hidden = true;
          el('pair-head').textContent = '请在被控电脑上确认';
          el('pair-copy').textContent = '核对两端设备编号，一致后在电脑上允许配对。';
          el('pair-print').textContent = pending;
          status('正在等待确认…');
          const until = Date.now() + 300000;
          while (Date.now() < until) {
            await new Promise(ok => setTimeout(ok, 1800));
            if (await isPaired()) return resolve();
          }
          location.reload();
        } catch (error) {
          el('pair-next').disabled = false;
          status(error.message + ' 如已确认配对，请刷新页面。');
        }
      };
    }
    boot().catch(error => status(error.message + ' 请刷新重试。'));
  });
  return { ready, api, signed };
})();
