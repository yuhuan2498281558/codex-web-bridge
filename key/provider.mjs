import { createHmac } from 'node:crypto';
import { bad } from '../http.mjs';

const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/;
const noAuth = () => bad(401, 'Key 不可用，请核对所选节点和 Key。', 'invalid_key');
const unavailable = () => bad(503, '暂时无法向所选节点验证 Key，请稍后再试。', 'provider_unavailable');

export function providersFrom(entries, { allowLocal = false } = {}) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 32) throw new Error('请配置 1 到 32 个上游节点。');
  const providers = new Map();
  for (const entry of entries) {
    const { id, label, baseUrl, models, defaultModel } = entry;
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) || typeof id !== 'string' || providers.has(id) ||
        typeof label !== 'string' || !label.trim() || label.length > 60) throw new Error('节点标识或名称不正确。');
    const url = new URL(baseUrl);
    const loopback = allowLocal && url.protocol === 'http:' && url.hostname === '127.0.0.1';
    if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash ||
        !url.pathname.replace(/\/$/, '').endsWith('/v1')) {
      throw new Error('上游需使用固定 HTTPS 地址，以 /v1 结尾，不可携带凭据或查询参数。');
    }
    if (models !== undefined && (!Array.isArray(models) || !models.length ||
        models.some(name => typeof name !== 'string' || !modelId.test(name)))) throw new Error('节点模型列表不正确。');
    if (defaultModel && (!modelId.test(defaultModel) || (models && !models.includes(defaultModel)))) {
      throw new Error('节点默认模型需在可用列表内。');
    }
    providers.set(id, { id, label, baseUrl: url.href.replace(/\/$/, ''), models, defaultModel });
  }
  return providers;
}

// Stable, non-reversible directory identity. Identical keys on different
// nodes have separate histories. Neither browser parameters nor key suffixes
// are accepted as owner IDs.
export function ownerFor(secret, provider, key) {
  return createHmac('sha256', secret).update(provider.id).update('\0').update(key).digest('hex');
}

async function modelResponse(provider, key) {
  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  try {
    return await fetch(provider.baseUrl + '/models', {
      headers, redirect: 'error', signal: AbortSignal.timeout(9000), cache: 'no-store',
    });
  } catch { throw unavailable(); }
}

async function readModels(response) {
  const chunks = [];
  let size = 0;
  try {
    for await (const bytes of response.body) {
      size += bytes.length;
      if (size > 2 * 1024 * 1024) throw unavailable();
      chunks.push(bytes);
    }
    const list = JSON.parse(Buffer.concat(chunks, size).toString('utf8')).data;
    if (!Array.isArray(list)) throw unavailable();
    return new Set(list.map(model => model?.id).filter(name => typeof name === 'string' && modelId.test(name)));
  } catch { throw unavailable(); }
}

export function providerVerifier() {
  const checks = new Map();
  // A public /models catalogue is not proof of key ownership. Refuse to
  // enable this provider unless it actually requires authentication.
  async function requireAuthentication(provider) {
    const entry = checks.get(provider.id);
    if (entry && entry.until > Date.now()) return entry.pending;
    const pending = (async () => {
      const res = await modelResponse(provider);
      await res.body?.cancel();
      if (res.status !== 401 && res.status !== 403) {
        if (!res.ok) throw unavailable();
        throw bad(503, '该节点未启用模型列表鉴权，已暂停登录。', 'provider_auth_required');
      }
    })().catch(error => { checks.delete(provider.id); throw error; });
    checks.set(provider.id, { until: Date.now() + 60_000, pending });
    return pending;
  }
  return async (provider, key) => {
    if (!provider || typeof key !== 'string' || !/^[!-~]{8,256}$/.test(key)) throw noAuth();
    await requireAuthentication(provider);
    const response = await modelResponse(provider, key);
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) throw noAuth();
      if (response.status === 402) throw bad(402, '当前 Key 额度不足，请检查用量。');
      if (response.status === 429) throw bad(429, '所选节点暂时限流，请稍后再试。');
      throw unavailable();
    }
    const available = await readModels(response);
    const names = (provider.models || [...available]).filter(m => available.has(m));
    if (!names.length) throw bad(403, '这把 Key 暂无可用的对话模型。', 'no_models');
    return { models: [...new Set(names)].map(id => ({ id, label: id })),
      current: names.includes(provider.defaultModel) ? provider.defaultModel : names[0] };
  };
}
