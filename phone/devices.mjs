import { createHash, createPublicKey, randomInt, randomUUID, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { bad, equal } from '../http.mjs';

const unauthorized = () => bad(401, '请先在被控电脑上为此浏览器配对。', 'pair_required');
const fingerprint = spki => createHash('sha256').update(spki).digest('hex').slice(0, 8).toUpperCase();
function device(spki) {
  try {
    if (typeof spki !== 'string' || spki.length > 160) throw unauthorized();
    const key = createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
        key.export({ format: 'der', type: 'spki' }).toString('base64') !== spki) throw unauthorized();
    return { spki, key, fingerprint: fingerprint(spki) };
  } catch { throw unauthorized(); }
}

export function devices({ file, origin, onReset, now = Date.now }) {
  // Keep the original registration byte-for-byte. A second browser must
  // complete its own invitation and be explicitly approved on this PC.
  const slots = new Map([['phone', file], ['web', file && file + '.web.spki']]);
  const peers = new Map();
  for (const [slot, path] of slots) {
    if (path && existsSync(path)) peers.set(slot, { ...device(readFileSync(path, 'utf8')), lifetime: new AbortController() });
  }
  let invitation, epoch = randomUUID();
  const seen = new Map();
  function admin({ action, fingerprint, slot = 'phone' }) {
    if (!slots.has(slot)) throw bad(400, '请选择手机或电脑浏览器。');
    const path = slots.get(slot);
    const paired = peers.get(slot);
    if (invitation && invitation.until <= now()) invitation = null;
    if (action === 'invite') {
      if (paired || (invitation && invitation.slot !== slot)) throw bad(409, '请先完成或取消原配对。');
      invitation = { slot, code: String(randomInt(100000000)).padStart(8, '0'), attempts: 5, until: now() + 300000 };
    } else if (action === 'accept') {
      const pending = invitation?.pending;
      if (!pending || invitation.slot !== slot || paired || fingerprint !== pending.fingerprint)
        throw bad(409, '申请已过期，请重新配对。');
      if (path) writeFileSync(path, pending.spki, { mode: 0o600, flag: 'wx' });
      peers.set(slot, { ...pending, lifetime: new AbortController() });
      invitation = null;
    } else if (action === 'reset') {
      if (paired) {
        if (fingerprint !== undefined && fingerprint !== paired.fingerprint) throw bad(409, '配对已更改，请刷新页面。');
        if (path) unlinkSync(path);
        peers.delete(slot);
        paired.lifetime.abort();
        onReset(paired.lifetime.signal);
        if (!peers.size) { epoch = randomUUID(); seen.clear(); }
      }
      if (invitation?.slot === slot) invitation = null;
    } else if (action === 'cancel') {
      if (invitation?.slot === slot) invitation = null;
    } else if (action !== 'status') throw bad(400, '操作无效。');
    const active = invitation?.slot === slot ? invitation : null;
    return { origin, slot, paired: peers.get(slot)?.fingerprint, inviting: invitation?.slot,
      pairings: Object.fromEntries([...peers].map(([id, peer]) => [id, peer.fingerprint])),
      pending: active?.pending?.fingerprint, code: active?.code, seconds: active && Math.ceil((active.until - now()) / 1000) };
  }
  return {
    admin,
    hello: () => ({ epoch, now: now() }),
    pair({ code, spki }) {
      if (!invitation?.code || peers.has(invitation.slot) || invitation.until <= now()) throw unauthorized();
      if (!equal(code, invitation.code)) {
        if (--invitation.attempts <= 0) invitation = null;
        throw bad(401, '配对码无效，请检查电脑上的数字。');
      }
      const candidate = device(spki);
      if ([...peers.values()].some(peer => peer.spki === candidate.spki)) throw bad(409, '此浏览器已配对，请刷新页面。');
      invitation.pending = candidate;
      delete invitation.code;
      return { pending: invitation.pending.fingerprint };
    },
    authenticate({ payload, signature }) {
      if (!peers.size || typeof payload !== 'string' || typeof signature !== 'string' || signature.length !== 88) throw unauthorized();
      const bytes = Buffer.from(payload), sig = Buffer.from(signature, 'base64');
      const paired = [...peers.values()].find(peer => verify('sha256', bytes,
        { key: peer.key, dsaEncoding: 'ieee-p1363' }, sig));
      if (!paired) throw unauthorized();
      let message;
      try { message = JSON.parse(payload); } catch { throw unauthorized(); }
      const time = now(), nonce = message?.nonce;
      if (message?.origin !== origin || message.epoch !== epoch || !Number.isSafeInteger(message.time) ||
          Math.abs(time - message.time) > 60000 || typeof nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(nonce) ||
          seen.has(nonce)) throw unauthorized();
      for (const [id, until] of seen) if (until < time) seen.delete(id);
      if (seen.size >= 4096) throw bad(429, '请稍后再试。');
      seen.set(nonce, message.time + 60000);
      return { message, signal: paired.lifetime.signal };
    },
  };
}
