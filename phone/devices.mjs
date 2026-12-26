import { createHash, createPublicKey, randomInt, randomUUID, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { bad, equal } from '../http.mjs';

const unauthorized = () => bad(401, '请先在电脑上配对这台手机。', 'pair_required');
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
  let paired = file && existsSync(file) ? device(readFileSync(file, 'utf8')) : null;
  let invitation, lifetime = new AbortController(), epoch = randomUUID();
  const seen = new Map();
  function admin({ action, fingerprint }) {
    if (invitation && invitation.until <= now()) invitation = null;
    if (action === 'invite') {
      if (paired) throw bad(409, '请先解除原手机的配对。');
      invitation = { code: String(randomInt(100000000)).padStart(8, '0'), attempts: 5, until: now() + 300000 };
    } else if (action === 'accept') {
      const pending = invitation?.pending;
      if (!pending || paired || fingerprint !== pending.fingerprint) throw bad(409, '申请已过期，请重新配对。');
      if (file) writeFileSync(file, pending.spki, { mode: 0o600, flag: 'wx' });
      paired = pending;
      invitation = null;
    } else if (action === 'reset') {
      if (paired && file) unlinkSync(file);
      paired = invitation = null;
      lifetime.abort();
      lifetime = new AbortController();
      epoch = randomUUID();
      seen.clear();
      onReset();
    } else if (action !== 'status') throw bad(400, '操作无效。');
    return { origin, paired: paired?.fingerprint, pending: invitation?.pending?.fingerprint,
      code: invitation?.code, seconds: invitation && Math.ceil((invitation.until - now()) / 1000) };
  }
  return {
    admin,
    hello: () => ({ epoch, now: now() }),
    pair({ code, spki }) {
      if (!invitation?.code || paired || invitation.until <= now()) throw unauthorized();
      if (!equal(code, invitation.code)) {
        if (--invitation.attempts <= 0) invitation = null;
        throw bad(401, '配对码无效，请检查电脑上的数字。');
      }
      invitation.pending = device(spki);
      delete invitation.code;
      return { pending: invitation.pending.fingerprint };
    },
    authenticate({ payload, signature }) {
      if (!paired || typeof payload !== 'string' || typeof signature !== 'string' || signature.length !== 88 ||
          !verify('sha256', Buffer.from(payload), { key: paired.key, dsaEncoding: 'ieee-p1363' },
            Buffer.from(signature, 'base64'))) throw unauthorized();
      let message;
      try { message = JSON.parse(payload); } catch { throw unauthorized(); }
      const time = now(), nonce = message?.nonce;
      if (message?.origin !== origin || message.epoch !== epoch || !Number.isSafeInteger(message.time) ||
          Math.abs(time - message.time) > 60000 || typeof nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(nonce) ||
          seen.has(nonce)) throw unauthorized();
      for (const [id, until] of seen) if (until < time) seen.delete(id);
      if (seen.size >= 4096) throw bad(429, '请稍后再试。');
      seen.set(nonce, message.time + 60000);
      return { message, signal: lifetime.signal };
    },
  };
}
