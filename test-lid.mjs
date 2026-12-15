// يثبت إن رقم المرسل بيتحل صح بدل الـLID
import assert from 'node:assert';
import { resolveSender } from './src/wa.js';

const mem = new Map();
const store = {
  get: async (id) => mem.get(id) || null,
  put: async (id, d) => { mem.set(id, d); }
};
const log = { warn: () => {}, error: () => {}, info: () => {} };

// 1) remoteJidAlt فيه الرقم الحقيقي (الحالة الطبيعية)
let r = await resolveSender({}, {
  key: { remoteJid: '273250668015726@lid', remoteJidAlt: '201017876685@s.whatsapp.net', id: 'A' }
}, store, log);
assert.equal(r.phone, '201017876685'); assert.equal(r.resolved, 'pn');
console.log('1 remoteJidAlt ->', r.phone, r.resolved);

// 2) من غير alt: الحل من lidMapping
const sock = { signalRepository: { lidMapping: { getPNForLID: async (jid) => {
  assert.equal(jid, '98423588049071@lid');
  return '201007533407@s.whatsapp.net';
} } } };
r = await resolveSender(sock, { key: { remoteJid: '98423588049071@lid', id: 'B' } }, store, log);
assert.equal(r.phone, '201007533407'); assert.equal(r.resolved, 'lidMapping');
assert.equal(mem.get('inbox_lid_98423588049071').phone, '201007533407');
console.log('2 lidMapping ->', r.phone, r.resolved);

// 3) من الكاش (بعد ما اتخزن فوق) من غير أي مساعدة من السوكيت
r = await resolveSender({}, { key: { remoteJid: '98423588049071@lid', id: 'C' } }, store, log);
assert.equal(r.phone, '201007533407'); assert.equal(r.resolved, 'cache');
console.log('3 cache ->', r.phone, r.resolved);

// 4) رقم عادي مش LID
r = await resolveSender({}, { key: { remoteJid: '201234567890@s.whatsapp.net', id: 'D' } }, store, log);
assert.equal(r.phone, '201234567890');
console.log('4 plain jid ->', r.phone, r.resolved);

// 5) LID مش معروف: ماينفعش نخزنه كأنه رقم سليم
r = await resolveSender({}, { key: { remoteJid: '111222333444555@lid', id: 'E' } }, store, log);
assert.equal(r.resolved, 'lid-only');
console.log('5 unknown lid ->', r.phone, r.resolved, '(logged as warning)');

console.log('ALL PASS');
