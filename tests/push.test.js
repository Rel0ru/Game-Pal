import test from 'node:test'; import assert from 'node:assert/strict';
import { encrypt, b64u, unb64u, validSub } from '../src/push.js';
const jwk = (d, pub) => { const p = unb64u(pub); return { kty: 'EC', crv: 'P-256', d, x: b64u(p.slice(1, 33)), y: b64u(p.slice(33)), ext: true }; };
test('RFC 8291 appendix A vector', async () => {
  const pub = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8', imp = (k, u) => crypto.subtle.importKey('jwk', k, { name: 'ECDH', namedCurve: 'P-256' }, true, u), j = jwk('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', pub);
  const keys = { privateKey: await imp(j, ['deriveBits']), publicKey: await imp({ ...j, d: undefined }, []) };
  const out = await encrypt('When I grow up, I want to be a watermelon', 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg', { salt: unb64u('DGv6ra1nlYgDCS1FRnbzlw'), keys });
  assert.equal(b64u(out), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});
test('only real push services are accepted', () => {
  const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
  assert.ok(validSub({ endpoint: 'https://web.push.apple.com/abc', keys })); assert.ok(!validSub({ endpoint: 'https://evil.example/apple.com', keys })); assert.ok(!validSub({ endpoint: 'http://web.push.apple.com/x', keys }));
});
