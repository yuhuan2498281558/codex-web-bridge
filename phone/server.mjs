import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { bad, body, headers, reply, routeFor, trustedOrigin } from '../http.mjs';
import { attachment } from '../files.mjs';
import { loadAssets, serveAsset, serveLive } from '../web-common.mjs';
import { sends } from '../local-server.mjs';
import { devices } from './devices.mjs';
import { receiveAttachments } from './attachments.mjs';
import { phoneFrame } from './frames.mjs';
import { renderSVG } from './uqr.mjs';

const file = name => readFileSync(new URL(name, import.meta.url));
const asset = (name, type = 'text/javascript') => ({ bytes: file(name), type });
function pages() {
  const assets = loadAssets({phoneMode:true});
  assets.set('/phone.css', asset('phone.css', 'text/css'));
  assets.set('/device.js', asset('device.js'));
  assets.set('/phone.js', asset('phone.js'));
  assets.set('/attachments.js', asset('attachments.js'));
  assets.set('/output-ui.js', asset('output-ui.js'));
  assets.set('/viewer.html',asset('viewer.html','text/html'));
  const page = assets.get('/');
  page.bytes = Buffer.from(page.bytes.toString()
    .replace('viewport-fit=cover','viewport-fit=auto')
    .replace(/<!-- private-only -->[\s\S]*?<!-- \/private-only -->/g, '')
    .replace('<script defer src="./app.js', '<link rel="stylesheet" href="/phone.css"><script defer src="/device.js"></script><script defer src="/output-ui.js"></script><script defer src="/attachments.js"></script><script defer src="/phone.js"></script><script defer src="./app.js')
    .replace('<body>', '<body class="phone locked">' + file('panel.html').toString()));
  return assets;
}

function listener(address, assets, handle) {
  const { host, origin } = trustedOrigin(address);
  const server = createServer({ requestTimeout: 90000, headersTimeout: 10000, maxHeaderSize: 8192 }, async (req, res) => {
    try {
      if (req.headers.host !== host || !/^\/(?!\/)/.test(req.url) || req.url.length > 8192) throw bad(403, '无效来源。');
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && assets.has(path)) {
        if (path==='/viewer.html') {
          res.writeHead(200,{...headers,'X-Frame-Options':'SAMEORIGIN','Content-Type':'text/html; charset=utf-8',
            'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
            'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox allow-scripts"});
          return res.end(assets.get(path).bytes);
        }
        return serveAsset(assets, path, req, res);
      }
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-codex-phone'] !== '1' ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) throw bad(403, '请从配对页面访问。');
      const binary=path==='/rpc' && req.headers['content-type']==='application/octet-stream';
      const result = await handle(path, binary ? null : await body(req), res, binary ? req : null);
      if (!res.headersSent && !res.destroyed) reply(res, 200, result);
    } catch (error) {
      if (!req.complete) req.resume();
      if (res.headersSent || res.destroyed) return res.destroy();
      if (error.status) reply(res, error.status, { error: error.message, code: error.code });
      else reply(res, 502, { error: '未能确认电脑端结果，请核对对话后再试。' });
    }
  });
  server.maxConnections = 64;
  return server;
}

function route(path, data) {
  if (typeof path !== 'string' || !/^(status|projects|models|threads)([/?]|$)/.test(path) || /[\\#]/.test(path)) throw bad(404, '未知操作。');
  const method = data === undefined ? 'GET' : 'POST';
  if (method==='POST' && path==='threads') {
    if (!data.project || !data.root || data.fork || data.restore || data.confirm!==data.project+'/'+data.root) throw bad(403,'请确认新对话所在项目。');
    return {action:'create'};
  }
  const match = /^threads\/([a-f0-9-]{36})\/(scope|select|release|steer|wait|cancel|fork|output)$/.exec(path);
  if (method === 'POST' && match) return { id: match[1], action: match[2] };
  const result = routeFor(method, new URL('/api/' + path, 'http://localhost'));
  if (!['projects', 'list', 'status', 'history', 'live', 'models', 'send', 'stop'].includes(result.action) ||
      (!result.id && !['projects', 'list', 'status'].includes(result.action) &&
        !(result.action==='models' && result.project && result.root))) throw bad(403, '请先选择项目或对话。');
  return result;
}

export function phoneServers({ agent, phone, address, localAddress, deviceFile, linkState }) {
  const origin = trustedOrigin(address).origin;
  if (trustedOrigin(localAddress).hostname !== '127.0.0.1' || origin === trustedOrigin(localAddress).origin) throw Error('需要独立本机管理地址。');
  const receipts = new WeakMap();
  let reading = 0, uploading = 0;
  async function receive(stream) {
    let reserved=false;
    try {
      return await receiveAttachments(stream,auth,()=>{
        if (uploading>=2) throw bad(429,'已有附件正在上传，请稍后再试。');
        reserved=true;
        uploading++;
      });
    } finally { if (reserved) uploading--; }
  }
  const auth = devices({ origin, file: deviceFile, onReset(signal) { phone.reset(signal); receipts.delete(signal); } });
  const admin = listener(localAddress, new Map([
    ['/', asset('admin.html','text/html')], ['/admin.js', asset('admin.js')], ['/phone.css', asset('phone.css','text/css')],
    ['/icon.svg', { bytes: readFileSync(new URL('../public/icon.svg', import.meta.url)), type:'image/svg+xml' }],
    // Encode the public address only. No one-time codes, keys or approval links.
    ['/entry.svg', { bytes: Buffer.from(renderSVG(origin + '/', { border: 4 })), type:'image/svg+xml' }],
  ]), (path, data) => {
    if (path !== '/device') throw bad(404, '地址不存在。');
    if (linkState && ['invite', 'accept'].includes(data.action) && linkState() !== 'online')
      throw bad(409, '请先确认公网入口已连接到这台电脑。');
    return {...auth.admin(data),bridge:'codex-phone-v2',link:linkState?.() || 'online',waiting:Boolean(phone.waitingThread())};
  });
  const gateway = listener(address, pages(), async (path, envelope, res, stream) => {
    if (path === '/hello') return auth.hello();
    if (path === '/pair') return auth.pair(envelope);
    if (path !== '/rpc') throw bad(404, '地址不存在。');
    const { message, signal, attachments } = stream ? await receive(stream) : auth.authenticate(envelope);
    if (!attachments && message.data?.attachments!==undefined) throw bad(400,'请重新选择附件。');
    if (signal.aborted) throw bad(401,'已解除配对。');
    if (message.path === 'check') return { ok: true };
    const data = message.data;
    if (data !== undefined && (!data || typeof data !== 'object' || Array.isArray(data))) throw bad(400, '无效请求。');
    const request = route(message.path, data);
    if (request.action === 'live') return serveLive(agent, request, res, signal,
      message.stream === 'delta-v1' ? phoneFrame : undefined, 4);
    if (request.action === 'send' && (data.fork || data.restore || data.project || data.root)) throw bad(403, '只允许接续原对话。');
    const run = () => agent.request({ ...request, signal, attachments }, data);
    if (request.action==='output') {
      if (!/^[a-f0-9]{32}$/.test(data.key) || Object.keys(data).length!==1) throw bad(400,'请选择对话中的输出文件。');
      if (reading>=2) throw bad(429,'已有文件正在打开，请稍后再试。');
      reading++;
      let sent=false;
      try {
        const {name,bytes}=await run();
        if (signal.aborted || res.destroyed) throw bad(401,'已解除配对。');
        const abort=()=>res.destroy();
        signal.addEventListener('abort',abort,{once:true});
        res.once('close',()=>{reading--;signal.removeEventListener('abort',abort);});
        sent=true;
        res.writeHead(200,{...headers,'Content-Type':'application/octet-stream',
          'Content-Disposition':attachment(name),'Content-Length':bytes.length});
        res.end(bytes);
        return;
      } finally { if(!sent) reading--; }
    }
    if (!receipts.has(signal)) receipts.set(signal, sends());
    const result = await (['create','wait','fork','send','steer'].includes(request.action) ?
      receipts.get(signal)({ id: request.id + '/' + request.action }, data, run) : run());
    if (signal.aborted) throw bad(401, '已解除配对。', 'pair_required');
    if (request.action === 'status' || request.action === 'history') return { ...result, controlled: phone.current(signal),
      waitingThread: phone.waitingThread(signal), ...(request.id && phone.detail(request.id, signal)) };
    return result;
  });
  return { admin, gateway, hello: auth.hello };
}
