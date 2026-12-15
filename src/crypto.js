import crypto from 'crypto';

const KEY = (process.env.CREDS_KEY || '').trim();

function key32() {
  if (!KEY) throw new Error('CREDS_KEY missing');
  return crypto.createHash('sha256').update(KEY).digest();
}

const toJSON = (k, v) => (v && v.type === 'Buffer' && Array.isArray(v.data)) ? { __b64: Buffer.from(v.data).toString('base64') } : v;
const fromJSON = (k, v) => (v && typeof v === 'object' && typeof v.__b64 === 'string') ? Buffer.from(v.__b64, 'base64') : v;

export function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key32(), iv);
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj, toJSON), 'utf8')), c.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

export function open(blob) {
  if (!blob || !blob.ct) return null;
  const d = crypto.createDecipheriv('aes-256-gcm', key32(), Buffer.from(blob.iv, 'base64'));
  d.setAuthTag(Buffer.from(blob.tag, 'base64'));
  const pt = Buffer.concat([d.update(Buffer.from(blob.ct, 'base64')), d.final()]);
  return JSON.parse(pt.toString('utf8'), fromJSON);
}
