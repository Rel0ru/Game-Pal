export const json = (o, status = 200, extra = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
export const num = x => (x === null || x === undefined || x === '' ? null : Number(x));
export const nowS = () => Math.floor(Date.now() / 1000);
export const isoToS = s => (s ? Math.floor(Date.parse(s) / 1000) : null);
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export function b64ToBytes(b64) { const s = atob(b64); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
export function bytesToB64(buf) { const a = new Uint8Array(buf); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); }
export async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// constant-time-ish comparison of two strings via their hashes
export async function safeEqual(a, b) { return (await sha256Hex(String(a || ''))) === (await sha256Hex(String(b || ''))) && !!a; }
// Token bucket: `rate` tokens per second, burst `cap`. take(cost) resolves when the tokens are available.
export class Bucket {
  constructor(rate, cap) { this.rate = rate; this.cap = cap; this.tokens = cap; this.at = Date.now(); }
  async take(cost = 1) {
    for (;;) {
      const t = Date.now(); this.tokens = Math.min(this.cap, this.tokens + (t - this.at) / 1000 * this.rate); this.at = t;
      if (this.tokens >= cost) { this.tokens -= cost; return; }
      await sleep(Math.ceil((cost - this.tokens) / this.rate * 1000));
    }
  }
}
