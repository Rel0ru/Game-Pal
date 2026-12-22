// Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) with WebCrypto only. The app's key pair is generated once and kept in
// the Durable Object; the browser's push service (Apple's, for an iPhone) delivers to the lock screen.
const te = new TextEncoder();
export const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const concat = (...xs) => { const out = new Uint8Array(xs.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of xs) { out.set(x, i); i += x.length; } return out; };
const EC = { name: 'ECDH', namedCurve: 'P-256' };

export async function generateVapid() {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { priv: await crypto.subtle.exportKey('jwk', k.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', k.publicKey)) };
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
// opts lets the test inject the RFC's fixed salt and sender key
export async function encrypt(payload, p256dh, auth, opts = {}) {
  const ua = unb64u(p256dh), secret = unb64u(auth), salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const as = opts.keys || await crypto.subtle.generateKey(EC, true, ['deriveBits']), asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('raw', ua, EC, false, []) }, as.privateKey, 256));
  const ikm = await hkdf(secret, shared, concat(te.encode('WebPush: info\0'), ua, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16), nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']), concat(te.encode(payload), Uint8Array.of(2)));
  return concat(salt, Uint8Array.of(0, 0, 16, 0, asPub.length), asPub, new Uint8Array(body));
}
async function vapidHeader(endpoint, vapid, subject) {
  const enc = o => b64u(te.encode(JSON.stringify(o))), head = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const key = await crypto.subtle.importKey('jwk', vapid.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return `vapid t=${head}.${b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head)))}, k=${vapid.pub}`;
}
// Returns the push service's status. 404/410 mean the subscription is gone. TTL: a stale alert is worthless.
export async function sendPush(sub, payload, vapid, subject, { ttl = 300, topic } = {}) {
  const r = await fetch(sub.endpoint, { method: 'POST', body: await encrypt(JSON.stringify(payload), sub.keys.p256dh, sub.keys.auth), signal: AbortSignal.timeout(10_000),
    headers: { authorization: await vapidHeader(sub.endpoint, vapid, subject), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(ttl), urgency: 'high', ...(topic ? { topic } : {}) } });
  const text = r.ok ? '' : (await r.text()).slice(0, 200); if (r.ok) await r.body?.cancel();
  return { status: r.status, text };
}
const HOSTS = [/^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
// Only real push services: the Worker must not be made to POST to arbitrary addresses
export function validSub(s) {
  try { const u = new URL(s.endpoint); return u.protocol === 'https:' && HOSTS.some(h => h.test(u.hostname)) && unb64u(s.keys.p256dh).length === 65 && unb64u(s.keys.auth).length === 16; } catch { return false; }
}
