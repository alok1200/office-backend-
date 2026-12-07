import crypto from 'node:crypto';
import { query } from '../db/index.js';

const PUSH_GATEWAYS = /^(?:fcm\.googleapis\.com|android\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)+push\.apple\.com|(?:[a-z0-9-]+\.)+(?:notify|wns)\.windows\.com)$/;

function isSupportedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash && PUSH_GATEWAYS.test(url.hostname);
  } catch {
    return false;
  }
}

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

/**
 * Generate a P-256 VAPID key pair (RFC 8292) using Node built-in crypto.
 */
export function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: toBase64Url(ecdh.getPublicKey()),
    privateKey: toBase64Url(ecdh.getPrivateKey()),
  };
}

let cachedVapid = null;

export async function getVapidConfig() {
  const envPublic = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim();
  const envSubject = process.env.VAPID_SUBJECT?.trim() || 'mailto:admin@knooviq.com';
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate, subject: envSubject };
  }
  if (cachedVapid) return cachedVapid;

  const existing = await query('SELECT public_key, private_key, subject FROM push_vapid_keys WHERE id = 1');
  if (existing.rows.length > 0) {
    cachedVapid = {
      publicKey: existing.rows[0].public_key,
      privateKey: existing.rows[0].private_key,
      subject: envSubject || existing.rows[0].subject,
    };
    return cachedVapid;
  }

  const generated = generateVapidKeys();
  await query(
    `INSERT INTO push_vapid_keys (id, public_key, private_key, subject)
     VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO NOTHING`,
    [generated.publicKey, generated.privateKey, envSubject]
  );
  const stored = await query('SELECT public_key, private_key, subject FROM push_vapid_keys WHERE id = 1');
  cachedVapid = {
    publicKey: stored.rows[0].public_key,
    privateKey: stored.rows[0].private_key,
    subject: envSubject || stored.rows[0].subject,
  };
  return cachedVapid;
}

function createVapidPrivateKeyObject(publicKeyB64Url, privateKeyB64Url) {
  const pubBytes = fromBase64Url(publicKeyB64Url);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error('Invalid VAPID public key format.');
  }
  const x = toBase64Url(pubBytes.subarray(1, 33));
  const y = toBase64Url(pubBytes.subarray(33, 65));
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d: privateKeyB64Url },
    format: 'jwk',
  });
}

export function buildVapidHeaders(endpoint, vapid) {
  const origin = new URL(endpoint).origin;
  const header = toBase64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const payload = toBase64Url(JSON.stringify({ aud: origin, exp, sub: vapid.subject }));
  const unsigned = `${header}.${payload}`;
  const privateKeyObj = createVapidPrivateKeyObject(vapid.publicKey, vapid.privateKey);
  const sig = crypto.sign('sha256', Buffer.from(unsigned, 'utf8'), {
    key: privateKeyObj,
    dsaEncoding: 'ieee-p1363',
  });
  const jwt = `${unsigned}.${toBase64Url(sig)}`;
  return {
    Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
    'Crypto-Key': `p256ecdsa=${vapid.publicKey}`,
  };
}

/**
 * Encrypt a Web Push payload according to RFC 8291 (aes128gcm content encoding).
 */
export function encryptWebPushPayload(payloadObj, p256dhB64Url, authB64Url) {
  const plaintext = Buffer.isBuffer(payloadObj)
    ? payloadObj
    : Buffer.from(typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj), 'utf8');

  const userPublicKey = fromBase64Url(p256dhB64Url);
  const authSecret = fromBase64Url(authB64Url);
  if (userPublicKey.length !== 65 || authSecret.length < 16) {
    throw new Error('Invalid push subscription encryption keys.');
  }

  const serverEcdh = crypto.createECDH('prime256v1');
  serverEcdh.generateKeys();
  const serverPublicKey = serverEcdh.getPublicKey();
  const sharedSecret = serverEcdh.computeSecret(userPublicKey);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userPublicKey,
    serverPublicKey,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  // Append RFC 8188 delimiter (0x02 for final record)
  const paddedPlaintext = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(paddedPlaintext), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 header: salt(16) || rs(4) || idlen(1) || keyid(65)
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([serverPublicKey.length]), serverPublicKey]);
  return Buffer.concat([header, ciphertext]);
}

export function validatePushSubscriptionInput(sub) {
  if (!sub || typeof sub !== 'object') return { valid: false, error: 'Push subscription object is required.' };
  const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint.trim() : '';
  const p256dh = typeof sub.keys?.p256dh === 'string' ? sub.keys.p256dh.trim() : '';
  const auth = typeof sub.keys?.auth === 'string' ? sub.keys.auth.trim() : '';
  if (!isSupportedPushEndpoint(endpoint)) return { valid: false, error: 'Unsupported browser push service.' };
  if (!/^[A-Za-z0-9_-]{87}$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(auth)) {
    return { valid: false, error: 'Invalid push encryption keys.' };
  }
  try {
    crypto.ECDH.convertKey(fromBase64Url(p256dh), 'prime256v1');
  } catch {
    return { valid: false, error: 'Invalid push encryption keys.' };
  }
  return { valid: true, endpoint, p256dh, auth };
}

/**
 * Send a Web Push message with safe retries on transient errors.
 */
export async function sendWebPush(subscription, payload, { maxRetries = 2, fetchImpl = fetch } = {}) {
  if (!validatePushSubscriptionInput({ endpoint: subscription.endpoint, keys: subscription }).valid) {
    return { ok: false, expired: true, attempts: 0, error: 'Invalid or unsupported push subscription.' };
  }
  const vapid = await getVapidConfig();
  const body = encryptWebPushPayload(payload, subscription.p256dh, subscription.auth);
  const vapidHeaders = buildVapidHeaders(subscription.endpoint, vapid);

  let lastError = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    attempts += 1;
    try {
      const res = await fetchImpl(subscription.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          ...vapidHeaders,
          TTL: '3600',
          Urgency: 'high',
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'Content-Length': String(body.length),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.body) void res.body.cancel().catch(() => {});

      if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status, attempts };
      }

      if (res.status === 404 || res.status === 410) {
        return { ok: false, expired: true, status: res.status, attempts, error: `Subscription expired (HTTP ${res.status})` };
      }

      lastError = `Push gateway error (HTTP ${res.status})`;
      if (res.status !== 429 && res.status < 500) {
        return { ok: false, expired: false, status: res.status, attempts, error: lastError };
      }
    } catch (err) {
      lastError = err?.message || 'Network error while sending push notification';
    }

    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }

  return { ok: false, expired: false, status: 0, attempts, error: lastError || 'Push delivery failed' };
}
