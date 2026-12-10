// Request signing for Kalshi (Ed25519 or RSA-PSS over ts + METHOD + path) and Polymarket US (Ed25519).
import { b64ToBytes, bytesToB64 } from './util.js';

function derLen(n) { if (n < 128) return [n]; const out = []; while (n) { out.unshift(n & 255); n >>= 8; } return [0x80 | out.length, ...out]; }
const der = (tag, bytes) => Uint8Array.from([tag, ...derLen(bytes.length), ...bytes]);
function wrapPkcs1(pkcs1) {
  const version = [0x02, 0x01, 0x00];
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, Uint8Array.from([...version, ...algId, ...der(0x04, pkcs1)]));
}

// Accepts a full PEM (KALSHI_PRIVATE_KEY) or only its base64 body (KALSHI_PRIVATE_KEY_B64, PKCS#8 Ed25519).
export function kalshiPem(env) {
  const raw = String(env.KALSHI_PRIVATE_KEY || env.KALSHI_PRIVATE_KEY_B64 || '').trim();
  if (!raw) return null;
  const pem = raw.replace(/\\n/g, '\n');
  return /BEGIN/.test(pem) ? pem : `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----`;
}

export async function loadKalshiKey(pem) {
  let bytes = b64ToBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  if (/BEGIN RSA PRIVATE KEY/.test(pem)) {
    return { alg: 'RSA', key: await crypto.subtle.importKey('pkcs8', wrapPkcs1(bytes), { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']) };
  }
  try { return { alg: 'Ed25519', key: await crypto.subtle.importKey('pkcs8', bytes, { name: 'Ed25519' }, false, ['sign']) }; }
  catch { return { alg: 'RSA', key: await crypto.subtle.importKey('pkcs8', bytes, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']) }; }
}

export async function signWith(k, msg) {
  const data = new TextEncoder().encode(msg);
  const sig = k.alg === 'Ed25519' ? await crypto.subtle.sign({ name: 'Ed25519' }, k.key, data)
    : await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, k.key, data);
  return bytesToB64(sig);
}

// Polymarket US secret: base64 of a 32-byte seed or 64-byte (seed + public) Ed25519 key.
export async function loadPmKey(secret) {
  const raw = b64ToBytes(String(secret || '').trim());
  if (raw.length !== 32 && raw.length !== 64) throw new Error(`POLYMARKET_US_SECRET_KEY decodes to ${raw.length} bytes, expected 32 or 64`);
  const pk8 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20, ...raw.slice(0, 32)]);
  return { alg: 'Ed25519', key: await crypto.subtle.importKey('pkcs8', pk8, { name: 'Ed25519' }, false, ['sign']) };
}
