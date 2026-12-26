/**
 * Vats Al-Majma — WhatsApp bridge + inbox API.
 * One process: linked-device WhatsApp connection, inbox REST API for the web app,
 * and the outbox poller that sends staff replies from the complex number.
 */
import { setDefaultResultOrder } from 'node:dns';
/* بعض الاستضافات بتحاول IPv6 الأول وده بيعمل ETIMEDOUT مع سيرفرات ميديا واتساب */
try { setDefaultResultOrder('ipv4first'); } catch (e) {}
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import express from 'express';
import pino from 'pino';
import { createClient } from '@supabase/supabase-js';
import { createWa } from './wa.js';
import { makeStore } from './store.js';

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
  STAFF_TOKEN,
  PORT = 8080,
  ALLOW_ORIGIN = '*',
  GOOGLE_CLIENT_ID = '',
  GOOGLE_CLIENT_SECRET = '',
  PUBLIC_URL = '',
  OUTBOX_POLL_MS = 3000
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) { console.error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing'); process.exit(1); }
if (!STAFF_TOKEN) { console.error('STAFF_TOKEN missing'); process.exit(1); }

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const store = makeStore(supabase, logger);
const nowMs = () => Date.now();

/* ---------------- inbox storage ---------------- */

const MEDIA_BUCKET = 'inbox-media';
const MAX_DIM = 1280;
const JPEG_QUALITY = 80;

/* رفع على استضافة مجانية عامة كمسار بديل لما ميديا واتساب تفشل (اختيار أستاذ رجب) */
async function uploadCatbox(buffer, fileName, mimetype) {
  const fd = new FormData();
  fd.append('reqtype', 'fileupload');
  fd.append('fileToUpload', new Blob([buffer], { type: mimetype || 'application/octet-stream' }), fileName || 'file');
  const r = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
  const t = (await r.text()).trim();
  if (!/^https?:\/\//.test(t)) throw new Error('catbox_failed: ' + t.slice(0, 100));
  return t;
}

/* تصغير الصور قبل الرفع: أسرع وأخف وبيقلل فشل الرفع */
async function shrinkImage(buffer, mimetype) {
  if (!/^image\//i.test(mimetype || '')) return { buffer, mimetype };
  try {
    const { Jimp, JimpMime } = await import('jimp');
    const img = await Jimp.read(buffer);
    const w = img.bitmap.width, h = img.bitmap.height;
    const big = Math.max(w, h) > MAX_DIM;
    const heavy = buffer.length > 300 * 1024;
    if (!big && !heavy) return { buffer, mimetype };
    if (big) {
      const scale = MAX_DIM / Math.max(w, h);
      img.resize({ w: Math.round(w * scale), h: Math.round(h * scale) });
    }
    const out = await img.getBuffer(JimpMime.jpeg, { quality: JPEG_QUALITY });
    if (out && out.length && out.length < buffer.length) return { buffer: out, mimetype: 'image/jpeg' };
    return { buffer, mimetype };
  } catch (e) {
    logger.warn({ err: e.message }, 'image shrink skipped');
    return { buffer, mimetype };
  }
}
const MEDIA_MAX = 100 * 1024 * 1024;

/* كاش في الذاكرة: القوائم والرسايل تترد من الرام بدل ما نسأل Supabase كل طلب */
const memCache = new Map();
let cacheGen = 0;
function cacheBust() { cacheGen++; memCache.clear(); }
function sendJson(res, obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  res.setHeader('content-type', 'application/json; charset=utf-8');
  const ae = String((res.req && res.req.headers['accept-encoding']) || '');
  if (/\bgzip\b/.test(ae) && buf.length > 512) {
    res.setHeader('content-encoding', 'gzip');
    res.setHeader('vary', 'accept-encoding');
    return res.end(zlib.gzipSync(buf));
  }
  return res.end(buf);
}
async function cachedJson(res, key, ttlMs, producer) {
  const k = cacheGen + ':' + key;
  const now = Date.now();
  const hit = memCache.get(k);
  if (hit && now - hit.t < ttlMs) {
    res.setHeader('x-cache', 'hit');
    return sendJson(res, hit.body);
  }
  const body = await producer();
  memCache.set(k, { t: now, body });
  if (memCache.size > 400) { for (const [kk, vv] of memCache) if (now - vv.t > 60000) memCache.delete(kk); }
  res.setHeader('x-cache', 'miss');
  return sendJson(res, body);
}

/* روابط خاصة: الملفات مش عامة، والرابط موقّع وبينتهي (٧ أيام لكل توقيع) */
const LINK_SECRET = process.env.LINK_SECRET || STAFF_TOKEN;
const baseUrl = () => (PUBLIC_URL || 'https://whats-al-majma-bridge.onrender.com').replace(/\/$/, '');
function linkSig(payload) {
  return crypto.createHmac('sha256', LINK_SECRET).update(payload).digest('base64url').slice(0, 20);
}
function makeLink(kind, ref) {
  const payload = kind + '.' + Buffer.from(String(ref), 'utf8').toString('base64url');
  return baseUrl() + '/m/' + payload + '.' + linkSig(payload);
}

/* نرفع المرفق على تخزين Supabase ونرجّع رابط عام يفتح من التطبيق */
async function uploadMediaFull(buffer, mimetype, fileName) {
  const safe = String(fileName || 'file').replace(/[^\w.\-]+/g, '_').slice(-60) || 'file';
  const path = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '-' + safe;
  const { error } = await supabase.storage.from(MEDIA_BUCKET).upload(path, buffer, { contentType: mimetype || 'application/octet-stream', upsert: true });
  if (error) throw new Error('upload_failed: ' + error.message);
  /* نسخة احتياطية تانية لنفس الملف — مفيش أي كود بيمسح الميديا */
  let backup = '';
  try {
    const bpath = 'backup/' + path;
    const r2 = await supabase.storage.from(MEDIA_BUCKET).upload(bpath, buffer, { contentType: mimetype || 'application/octet-stream', upsert: true });
    if (!r2.error) backup = makeLink('s', bpath);
    else logger.warn({ err: r2.error.message }, 'media backup failed');
  } catch (e) { logger.warn({ err: e.message }, 'media backup failed'); }
  return { url: makeLink('s', path), backup, path };
}

async function uploadMedia(buffer, mimetype, fileName) {
  const r = await uploadMediaFull(buffer, mimetype, fileName);
  return r.url;
}

/* رسالة واحدة = صف واحد مهما وصلت من كذا جلسة */
async function seenBefore(id) {
  if (!id) return false;
  const k = 'seen_msg_' + String(id).slice(0, 120);
  try {
    const row = await store.get(k);
    if (row) return true;
    await store.put(k, { at: Date.now() });
  } catch (e) { return false; }
  return false;
}

async function saveIncoming({ phone, name, text, at, lid, media, id }) {
  if (await seenBefore(id)) { logger.info({ id, phone }, 'duplicate message skipped'); return; }
  let mediaOut = null;
  if (media && media.buffer) {
    try {
      const up = await uploadMediaFull(media.buffer, media.mimetype, media.fileName);
      mediaOut = { url: up.url, backupUrl: up.backup, path: up.path, mimetype: media.mimetype || '', fileName: media.fileName || '', kind: media.kind || '', size: media.size || media.buffer.length };
    } catch (e) { logger.warn({ err: e.message }, 'incoming media upload failed'); }
  }
  const convId = 'inbox_conv_' + phone;
  const existing = await store.get(convId);
  const d = existing || {};
  await store.put(convId, {
    name: d.name || name || phone,
    phone,
    lid: lid || d.lid || '',
    ch: 'whatsapp',
    status: d.status === 'replied' ? 'replied' : 'new',
    lastText: text,
    lastAt: at,
    repliedBy: d.repliedBy || '',
    repliedAt: d.repliedAt || 0,
    unread: (Number(d.unread) || 0) + 1,
    createdAt: d.createdAt || at
  });
  const row = { conv: convId, dir: 'in', text, at, by: '', ch: 'whatsapp', sent: true };
  if (mediaOut) row.media = mediaOut;
  await store.put('inbox_msg_' + phone + '_' + at, row);
  /* 1.15: ربط معرّف رسالة واتساب بصفّها عشان الريأكشن يوصلها */
  if (id) { try { await store.put('msgid_' + id, { row: 'inbox_msg_' + phone + '_' + at, conv: convId, at, kind: mediaOut ? mediaOut.kind : '' }); } catch (e) {} }
  /* 1.14: نفس رسالة الجلسة تتحفظ كمان في /api/inbox عشان وكيل القارئ يقرأ من مكان واحد */
  try {
    await notifPush({
      id: 'wa_' + phone + '_' + at,
      app: 'whatsapp_session',
      line: 'المجمع',
      from: name || phone,
      text: text || '',
      media: mediaOut ? (mediaOut.kind === 'image' ? '[صورة]' : '[مرفق]') : '',
      mediaLabel: mediaOut ? (mediaOut.kind === 'image' ? '[صورة]' : '[مرفق]') : '',
      mediaUrl: mediaOut ? mediaOut.url : '',
      mediaKind: mediaOut ? mediaOut.kind : '',
      ver: 'bridge',
      imageState: mediaOut ? 'session' : 'none',
      imageSrc: mediaOut ? 'session' : '',
      imageNote: mediaOut ? 'من جلسة الواتساب' : '',
      imageUrl: mediaOut ? mediaOut.url : '',
      imageAt: mediaOut ? at : 0,
      imageSize: mediaOut && mediaOut.size ? mediaOut.size : 0,
      phone: 'session:' + phone,
      ts: at,
      at
    });
  } catch (e) { logger.warn({ err: e.message }, 'session mirror to inbox failed'); }
  logger.info({ phone, chars: text.length }, 'incoming saved');
}

/* 1.14: رسائل الجروبات — تتحفظ في محادثة جروب وتتنسخ في /api/inbox بـapp=whatsapp_group */
async function saveGroupIncoming({ groupJid, groupName, phone, name, text, at, media, id }) {
  if (await seenBefore(id)) { logger.info({ id, groupJid }, 'duplicate group message skipped'); return; }
  let mediaOut = null;
  if (media && media.buffer) {
    try {
      const up = await uploadMediaFull(media.buffer, media.mimetype, media.fileName);
      mediaOut = { url: up.url, backupUrl: up.backup, path: up.path, mimetype: media.mimetype || '', fileName: media.fileName || '', kind: media.kind || '', size: media.size || media.buffer.length };
    } catch (e) { logger.warn({ err: e.message }, 'group media upload failed'); }
  }
  const convId = 'inbox_conv_g' + groupJid;
  const existing = await store.get(convId);
  const d = existing || {};
  await store.put(convId, {
    name: groupName || d.name || groupJid,
    phone: 'g' + groupJid,
    ch: 'whatsapp',
    isGroup: true,
    groupJid,
    status: 'new',
    lastText: text,
    lastAt: at,
    unread: (Number(d.unread) || 0) + 1,
    createdAt: d.createdAt || at
  });
  const row = { conv: convId, dir: 'in', text, at, by: (name || phone || ''), ch: 'whatsapp', sent: true, group: groupName || '', from: name || '', phone: phone || '' };
  if (mediaOut) row.media = mediaOut;
  await store.put('inbox_msg_g' + groupJid + '_' + at, row);
  if (id) { try { await store.put('msgid_' + id, { row: 'inbox_msg_g' + groupJid + '_' + at, conv: convId, at, kind: mediaOut ? mediaOut.kind : '' }); } catch (e) {} }
  try {
    await notifPush({
      id: 'wg_' + groupJid + '_' + at,
      app: 'whatsapp_group',
      line: 'المجمع',
      group: groupName || '',
      groupJid,
      from: (name || '') + (phone ? ' (' + phone + ')' : ''),
      senderName: name || '',
      phone: phone || '',
      text: text || '',
      media: mediaOut ? (mediaOut.kind === 'image' ? '[صورة]' : '[مرفق]') : '',
      mediaLabel: mediaOut ? (mediaOut.kind === 'image' ? '[صورة]' : '[مرفق]') : '',
      mediaUrl: mediaOut ? mediaOut.url : '',
      mediaKind: mediaOut ? mediaOut.kind : '',
      ver: 'bridge',
      imageState: mediaOut ? 'session' : 'none',
      imageSrc: mediaOut ? 'group' : '',
      imageNote: mediaOut ? ('جروب: ' + (groupName || '')) : '',
      imageUrl: mediaOut ? mediaOut.url : '',
      imageAt: mediaOut ? at : 0,
      imageSize: mediaOut && mediaOut.size ? mediaOut.size : 0,
      ts: at,
      at
    });
  } catch (e) { logger.warn({ err: e.message }, 'group mirror to inbox failed'); }
  logger.info({ groupJid, phone, chars: (text || '').length }, 'group message saved');
}

/* 1.15: تخزين الريأكشن على الرسالة نفسها + إشعار في /api/inbox */
async function saveReaction(r) {
  const target = r && r.targetId ? await store.get('msgid_' + r.targetId) : null;
  const at = Number(r.at) || Date.now();
  const who = r.fromMe ? (r.phone || 'session') : (r.phone || r.name || 'unknown');
  if (target && target.row) {
    const row = (await store.get(target.row)) || {};
    const list = Array.isArray(row.reactions) ? row.reactions.slice(-20) : [];
    const keep = list.filter((x) => String(x.by) !== String(who));
    keep.push({ emoji: String(r.emoji || ''), by: who, name: r.name || '', fromMe: Boolean(r.fromMe), at });
    row.reactions = keep;
    await store.put(target.row, row);
  }
  try {
    await notifPush({
      id: 'wr_' + r.targetId + '_' + who,
      app: 'whatsapp_reaction',
      line: 'المجمع',
      from: r.name || who,
      groupJid: r.groupJid || '',
      text: (r.emoji ? r.emoji : '(مسح الريأكشن)') + (target && target.at ? ' على رسالة ' + new Date(target.at).toISOString().slice(11, 16) : ''),
      media: '', mediaLabel: '', ver: 'bridge', imageState: 'none', imageSrc: '',
      emoji: String(r.emoji || ''),
      fromMe: Boolean(r.fromMe),
      targetId: String(r.targetId || ''),
      targetRow: (target && target.row) || '',
      targetAt: (target && target.at) || 0,
      targetKind: (target && target.kind) || '',
      phone: r.phone || '',
      ts: at, at
    });
  } catch (e) { logger.warn({ err: e.message }, 'reaction push failed'); }
  return { stored: Boolean(target && target.row), target: (target && target.row) || '' };
}

async function listConversations() {
  const rows = await store.list('inbox_conv_');
  return rows.map((r) => ({
    id: r.id, name: (r.data && r.data.name) || (r.data && r.data.phone) || '', phone: (r.data && r.data.phone) || '',
    ch: 'whatsapp', status: (r.data && r.data.status) || 'new', lastText: (r.data && r.data.lastText) || '',
    unread: Number((r.data && r.data.unread) || 0),
    lastAt: Number((r.data && r.data.lastAt) || 0), repliedBy: (r.data && r.data.repliedBy) || '',
    repliedAt: Number((r.data && r.data.repliedAt) || 0), createdAt: Number((r.data && r.data.createdAt) || 0)
  })).sort((a, b) => b.lastAt - a.lastAt);
}

const mapMsg = (r) => ({
  id: r.id, conv: r.data.conv, dir: r.data.dir, text: r.data.text, at: Number(r.data.at) || 0,
  by: r.data.by || '', ch: 'whatsapp', sent: r.data.sent !== false,
  media: r.data.media || null,
  reactions: Array.isArray(r.data.reactions) ? r.data.reactions : []
});

/* آخر N رسالة بس — بالمعرّف (مفتاح أساسي) مش بفلترة jsonb، فبتفضل سريعة مع آلاف الرسايل */
async function listMessages(convId, { limit = 50, before = '' } = {}) {
  const phone = convId.replace('inbox_conv_', '');
  const take = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = await store.list('inbox_msg_' + phone + '_', {}, { order: 'desc', limit: take, lt: before || undefined });
  return { messages: rows.map(mapMsg).sort((a, b) => a.at - b.at), hasMore: rows.length === take };
}

const OUTBOX = 'inbox_outbox_pending';

async function outboxAdd(id) {
  const cur = (await store.get(OUTBOX)) || { ids: [] };
  const ids = Array.isArray(cur.ids) ? cur.ids : [];
  if (!ids.includes(id)) ids.push(id);
  await store.put(OUTBOX, { ids: ids.slice(-200) });
}
async function outboxRemove(id) {
  const cur = (await store.get(OUTBOX)) || { ids: [] };
  const ids = (Array.isArray(cur.ids) ? cur.ids : []).filter((x) => x !== id);
  await store.put(OUTBOX, { ids });
}

async function addReply({ convId, text, by }) {
  const at = nowMs();
  const phone = convId.replace('inbox_conv_', '');
  const msgId = 'inbox_msg_' + phone + '_' + at;
  /* كتابتين على التخزين بالتوازي بدل أربعة بالترتيب — أسرع بكتير في الإحساس */
  const [conv] = await Promise.all([store.get(convId), outboxAdd(msgId)]);
  await Promise.all([
    store.put(msgId, { conv: convId, dir: 'out', text, at, by, ch: 'whatsapp', sent: false }),
    /* phone لازم يتحفظ دايمًا: من غيره flushOutbox مش بيعرف يبعت وبيرمي الرسالة بصمت */
    store.put(convId, { ...(conv || {}), phone: (conv && conv.phone) || phone, status: 'replied', lastText: text, lastAt: at, repliedBy: by, repliedAt: at, unread: 0 })
  ]);
  return msgId;
}

async function markRead(convId) {
  const conv = await store.get(convId);
  if (!conv) return false;
  await store.put(convId, { ...conv, unread: 0 });
  return true;
}

/* بحث على السيرفر: بالاسم أو الرقم أو نص الرسالة */
async function searchAll(q) {
  const needle = String(q || '').trim();
  if (!needle) return { conversations: [], messages: [] };
  const like = '%' + needle.replace(/[%_]/g, '') + '%';
  const { data: convs, error: e1 } = await supabase.from('sl_records').select('id,data')
    .like('id', 'inbox_conv_%')
    .or(`data->>name.ilike.${like},data->>phone.ilike.${like},data->>lastText.ilike.${like}`)
    .limit(30);
  if (e1) logger.error({ err: e1.message }, 'search convs failed');
  const { data: msgs, error: e2 } = await supabase.from('sl_records').select('id,data')
    .like('id', 'inbox_msg_%')
    .ilike('data->>text', like)
    .order('id', { ascending: false })
    .limit(50);
  if (e2) logger.error({ err: e2.message }, 'search msgs failed');
  return {
    conversations: (convs || []).map((r) => ({
      id: r.id, name: (r.data && r.data.name) || '', phone: (r.data && r.data.phone) || '',
      lastText: (r.data && r.data.lastText) || '', lastAt: Number((r.data && r.data.lastAt) || 0),
      unread: Number((r.data && r.data.unread) || 0)
    })),
    messages: (msgs || []).map((r) => ({ id: r.id, conv: r.data.conv, text: r.data.text, at: Number(r.data.at) || 0, dir: r.data.dir, by: r.data.by || '' }))
  };
}

/* ---------------- whatsapp ---------------- */

const wa = createWa({
  store,
  logger,
  onIncoming: (m) => saveIncoming(m).then(() => cacheBust()).catch((e) => logger.error({ err: e.message }, 'saveIncoming failed')),
  onGroupIncoming: (m) => saveGroupIncoming(m).then(() => cacheBust()).catch((e) => logger.error({ err: e.message }, 'saveGroupIncoming failed')),
  onReaction: (r) => saveReaction(r).then(() => cacheBust()).catch((e) => logger.error({ err: e.message }, 'saveReaction failed')),
  onAlert: (a) => notifPush({
    id: 'alert_' + a.at,
    app: 'bridge_alert',
    line: 'المجمع',
    from: 'بريدج واتساب',
    text: 'انقطاع جلسة واتساب: ' + (a.code || '') + ' ' + (a.reason || ''),
    media: '', mediaLabel: '', ver: 'bridge', imageState: 'none', imageSrc: '',
    phone: 'session:' + (a.me || ''), ts: a.at, at: a.at
  }).catch((e) => logger.warn({ err: e.message }, 'alert push failed'))
});

/* قفل داخل العملية: المؤقت كل ٣ ثواني ومسار الرد بينادوا الدالة في نفس الوقت.
 * من غير القفل كانت الرسالة الواحدة تتبعت أكتر من مرة قبل ما تتحط عليها علامة sent. */
let flushing = false;

async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    const box = (await store.get(OUTBOX)) || { ids: [] };
    const ids = (Array.isArray(box.ids) ? box.ids : []).slice(0, 20);
    for (const id of ids) {
      const data = await store.get(id);
      if (!data || data.sent) { await outboxRemove(id); continue; }
      /* حماية للرسالة نفسها: لو محاولة إرسال بدأت خلال آخر ٦٠ ثانية منبعتهاش تاني.
       * بتحمي كمان لو الاستضافة عملت ريستارت في نص الإرسال. */
      const startedAt = Number(data.sendingAt || 0);
      if (startedAt && nowMs() - startedAt < 60000) continue;
      const conv = await store.get(data.conv);
      /* لو رقم المحادثة مش متسجل، بنستخرجه من معرّف الرسالة نفسه (inbox_msg_<phone>_<ms>)
       * ونصلّح صف المحادثة بدل ما نرمي الرسالة. الرمي الصامت ده كان بيضيّع تنبيهات فعلية. */
      let phone = conv && conv.phone;
      if (!phone && data.conv) {
        const guess = String(data.conv).replace('inbox_conv_', '');
        if (/^\d{8,15}$/.test(guess)) {
          phone = guess;
          await store.put(data.conv, { ...(conv || {}), phone: guess, ch: 'whatsapp' });
          logger.warn({ conv: data.conv, phone: guess }, 'conv phone was missing — repaired from id');
        }
      }
      if (!phone) { logger.error({ id, conv: data.conv }, 'outbox drop: no phone for conv'); await outboxRemove(id); continue; }
      const attempt = Number(data.sendCount || 0) + 1;
      await store.put(id, { ...data, sendingAt: nowMs(), sendCount: attempt });
      try {
        const res = await wa.sendText(phone, data.text);
        const waId = (res && res.key && res.key.id) || '';
        await store.put(id, { ...data, sendingAt: 0, sendCount: attempt, waId, sent: true, sentAt: nowMs() });
        await outboxRemove(id);
        logger.info({ conv: data.conv, waId, attempt }, 'reply sent');
      } catch (e) {
        await store.put(id, { ...data, sendingAt: 0, sendCount: attempt });
        logger.warn({ err: e.message, conv: data.conv, attempt }, 'reply send failed — will retry');
      }
    }
  } finally {
    flushing = false;
  }
}

/* ---------------- api ---------------- */

const app = express();
const smallJson = express.json({ limit: '256kb' });
app.use((req, res, next) => (req.path === '/api/send-media' || req.path === '/api/notif' ? next() : smallJson(req, res, next)));
const notifJson = express.json({ limit: '12mb' });
app.use((req, res, next) => (req.path === '/api/notif' ? notifJson(req, res, next) : next()));
const ORIGINS = String(ALLOW_ORIGIN || '*').split(',').map((x) => x.trim()).filter(Boolean);
app.use((req, res, next) => {
  // المصادقة بالتوكن مش بالكوكيز، فالسماح لأي أصل آمن ومش بيسمح بجلسة مستخدم
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type,x-staff-token,x-notif-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* البريدج مايقفلش لو حصل خطأ في وعد أو استثناء غير متوقع */
process.on('unhandledRejection', (e) => { try { logger.error({ err: String((e && e.message) || e) }, 'unhandledRejection'); } catch (_) {} });
process.on('uncaughtException', (e) => { try { logger.error({ err: String((e && e.message) || e) }, 'uncaughtException'); } catch (_) {} });

const auth = (req, res, next) => {
  if (req.get('x-staff-token') !== STAFF_TOKEN) return res.status(401).json({ error: 'unauthorized' });
  next();
};

app.get('/api/health', (req, res) => {
  /* عام: من غير كود الربط ولا أي سر */
  const s = wa.snapshot();
  res.json({ ok: true, ver: '1.18', status: s.status, connected: s.connected, number: s.number, uptimeSec: s.uptimeSec, error: s.error, pairingNeeded: !!(s.pairing && s.pairing.needed) });
});
app.get('/api/status', auth, (req, res) => res.json(wa.snapshot()));
app.get('/api/qr', auth, (req, res) => { const s = wa.slot(req.query.slot || 1); res.json({ status: s.status, connected: s.connected, number: s.number, qr: s.qr, qrAt: s.qrAt, pairCode: s.pairCode, pairAt: s.pairAt }); });
app.get('/api/pairing', auth, (req, res) => {
  const s = wa.slot(req.query.slot || 1);
  const ageSec = s.pairAt ? Math.round((Date.now() - s.pairAt) / 1000) : null;
  res.json({ status: s.status, connected: s.connected, number: s.number, phone: s.pairPhone, code: s.pairCode, pairError: s.pairError || '', ageSec, expiresInSec: s.pairAt ? Math.max(0, 90 - ageSec) : null, pairing: s.pairing });
});
app.get('/api/pairing/auto', auth, (req, res) => {
  const s = wa.snapshot();
  res.json({ status: s.status, connected: s.connected, pairing: s.pairing });
});
app.post('/api/pairing/restart', auth, (req, res) => {
  /* fire-and-forget: الطلب بيرجع فورًا عشان ما يتخطاش مهلة الـproxy، والكود يتقري من /api/pairing */
  const slot = Number(req.query.slot) || 1;
  res.json({ started: true, slot });
  wa.requestNewPairingCode(slot).catch((e) => logger.error({ err: e.message, slot }, 'pairing restart failed'));
});
app.post('/api/logout', auth, async (req, res) => { await wa.logout(req.query.slot || 1); res.json({ ok: true }); });
app.post('/api/pairing/reset', auth, async (req, res) => {
  try { res.json(await wa.resetSlot(req.query.slot || 2)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

/* 1.18: إيقاف مؤقت لمحاولات الربط التلقائي لسلوت (عشان rate-limit واتساب) */
app.post('/api/pairing/pause', auth, (req, res) => {
  try {
    const slot = Number(req.query.slot) || 2;
    const minutes = Number(req.query.minutes) || 45;
    res.json({ ok: true, ...wa.pauseAutoPair(slot, minutes) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/slots', auth, (req, res) => res.json({ slots: wa.slots(), summary: wa.snapshot() }));

app.get('/api/groups/debug', auth, async (req, res) => {
  try { res.json(await wa.debugGroups()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/groups', auth, async (req, res) => {
  try {
    const groups = await wa.listGroups();
    res.setHeader('cache-control', 'no-store');
    res.json({ count: groups.length, groups });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/conversations', auth, async (req, res) => {
  try {
    res.setHeader('cache-control', 'private, max-age=5');
    await cachedJson(res, 'convs', 5000, async () => ({ conversations: await listConversations() }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/messages', auth, async (req, res) => {
  const conv = String(req.query.conv || '');
  if (!conv.startsWith('inbox_conv_')) return res.status(400).json({ error: 'bad_conv' });
  try {
    res.setHeader('cache-control', 'private, max-age=5');
    const key = 'msgs:' + conv + ':' + String(req.query.limit || '') + ':' + String(req.query.before || '');
    await cachedJson(res, key, 5000, () => listMessages(conv, { limit: req.query.limit, before: String(req.query.before || '') }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/read', auth, async (req, res) => {
  const conv = String((req.body && req.body.conv) || '');
  if (!conv.startsWith('inbox_conv_')) return res.status(400).json({ error: 'bad_conv' });
  try { cacheBust(); res.json({ ok: await markRead(conv) }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/search', auth, async (req, res) => {
  try { res.json(await searchAll(req.query.q)); } catch (e) { res.status(500).json({ error: e.message }); }
});
/* تحديث دوري: الجديد بس من وقت معيّن (delta) بدل إعادة تحميل القائمة */
app.get('/api/updates', auth, async (req, res) => {
  const since = Number(req.query.since) || 0;
  try {
    const convs = await listConversations();
    const changed = since ? convs.filter((c) => c.lastAt > since) : convs;
    const unread = convs.reduce((n, c) => n + (c.unread || 0), 0);
    res.json({ serverTime: nowMs(), changed, unread, total: convs.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/* توحيد صيغة الرقم: 05xxxxxxxx و 5xxxxxxxx و +9665xxxxxxxx كلهم يبقوا 9665xxxxxxxx */
function normalizePhone(raw) {
  let d = String(raw || '').replace(/[^0-9]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^96605\d{8}$/.test(d)) return '966' + d.slice(4);      // 96605xxxxxxxx
  if (/^05\d{8}$/.test(d)) return '966' + d.slice(1);          // 05xxxxxxxx
  if (/^5\d{8}$/.test(d)) return '966' + d;                    // 5xxxxxxxx
  if (/^9665\d{8}$/.test(d)) return d;                          // 9665xxxxxxxx
  if (/^[1-9]\d{10,14}$/.test(d)) return d;                     // رقم دولي بكود دولة
  return '';
}

/* ---------------- Google Drive (تخزين المرفقات الكبيرة) ---------------- */
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_KEY = 'inbox_drive_auth';
const redirectUri = () => (PUBLIC_URL || 'https://whats-al-majma-bridge.onrender.com').replace(/\/$/, '') + '/api/drive/callback';

app.get('/api/drive/auth', auth, (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(400).json({ error: 'google_client_missing' });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: DRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true'
  }).toString();
  res.json({ url, redirect_uri: redirectUri() });
});

app.get('/api/drive/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.status(400).send('missing code');
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri(),
        grant_type: 'authorization_code'
      })
    });
    const j = await r.json();
    if (!j.refresh_token) return res.status(400).send('no refresh token: ' + JSON.stringify(j).slice(0, 200));
    await store.put(DRIVE_KEY, { refresh_token: j.refresh_token, at: nowMs() });
    logger.info('drive connected');
    res.send('<h3>تم ربط جوجل درايف بنجاح ✅</h3><p>يمكنك قفل الصفحة.</p>');
  } catch (e) {
    res.status(500).send('exchange failed: ' + e.message);
  }
});

async function driveToken() {
  const row = await store.get(DRIVE_KEY);
  if (!row || !row.refresh_token) return '';
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: row.refresh_token,
      grant_type: 'refresh_token'
    })
  });
  const j = await r.json();
  return j.access_token || '';
}

/* رفع ملف على درايف + رابط عام للقراءة */
async function uploadDrive(buffer, fileName, mimetype) {
  const token = await driveToken();
  if (!token) throw new Error('drive_not_connected');
  const boundary = 'b' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name: fileName || 'file' });
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n'),
    Buffer.from('--' + boundary + '\r\nContent-Type: ' + (mimetype || 'application/octet-stream') + '\r\n\r\n'),
    buffer,
    Buffer.from('\r\n--' + boundary + '--\r\n')
  ]);
  const up = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink,webContentLink', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'multipart/related; boundary=' + boundary },
    body,
    signal: AbortSignal.timeout(120000)
  });
  const file = await up.json();
  if (!file.id) throw new Error('drive_upload_failed: ' + JSON.stringify(file).slice(0, 160));
  return makeLink('d', file.id);
}

/* تحويل الرابط الموقّع لملف: من التخزين الخاص أو من درايف (ملفات خاصة) */
app.get('/m/:token', async (req, res) => {
  const t = String(req.params.token || '');
  const i = t.lastIndexOf('.');
  if (i < 0) return res.status(400).send('bad');
  const payload = t.slice(0, i);
  if (linkSig(payload) !== t.slice(i + 1)) return res.status(403).send('forbidden');
  const dot = payload.indexOf('.');
  const kind = payload.slice(0, dot);
  const ref = Buffer.from(payload.slice(dot + 1), 'base64url').toString('utf8');
  try {
    if (kind === 's') {
      /* الرابط لازم يرجّع الصورة نفسها: 200 + بايتات + content-type، من غير redirect
         ولا صفحة وسيطة — عشان أي وكيل أو fetch عادي يقدر ينزّلها مباشرة. */
      const { data, error } = await supabase.storage.from(MEDIA_BUCKET).download(ref);
      if (error || !data) return res.status(404).send('not found');
      const buf = Buffer.from(await data.arrayBuffer());
      const name = String(ref).split('/').pop() || 'file';
      let type = (data.type || '').trim();
      if (!type || !/^(image|video|audio|application)\//i.test(type)) {
        type = /\.jpe?g$/i.test(name) ? 'image/jpeg'
          : /\.png$/i.test(name) ? 'image/png'
          : /\.webp$/i.test(name) ? 'image/webp'
          : /\.(ogg|opus|mp3|m4a)$/i.test(name) ? 'audio/mpeg'
          : 'application/octet-stream';
      }
      res.setHeader('content-type', type);
      res.setHeader('content-length', String(buf.length));
      res.setHeader('content-disposition', 'inline; filename="' + name.replace(/[^\w.\-]+/g, '_') + '"');
      res.setHeader('cache-control', 'public, max-age=604800');
      return res.end(buf);
    }
    if (kind === 'd') {
      const token = await driveToken();
      if (!token) return res.status(503).send('drive not connected');
      const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(ref) + '?alt=media', {
        headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(120000)
      });
      if (!r.ok) return res.status(404).send('not found');
      res.setHeader('content-type', r.headers.get('content-type') || 'application/octet-stream');
      res.setHeader('cache-control', 'private, max-age=300');
      return res.send(Buffer.from(await r.arrayBuffer()));
    }
  } catch (e) {
    logger.warn({ err: e.message }, 'media link failed');
    return res.status(500).send('err');
  }
  return res.status(400).send('bad');
});

app.get('/api/drive/status', auth, async (req, res) => {
  const row = await store.get(DRIVE_KEY);
  res.json({ connected: !!(row && row.refresh_token), client_configured: !!GOOGLE_CLIENT_ID, redirect_uri: redirectUri() });
});

/* فحص رقم بس من غير إرسال أي حاجة */
app.get('/api/check-number', auth, async (req, res) => {
  const digits = normalizePhone(req.query.phone);
  if (!digits) return res.status(400).json({ error: 'bad_phone' });
  try {
    const r = await wa.checkNumber(digits);
    res.json({ phone: digits, exists: !!r.exists });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* بدء محادثة مع رقم جديد: نتأكد إنه على واتساب الأول، وبعدين نبعت أول رسالة */
app.post('/api/new-chat', auth, async (req, res) => {
  const { phone, text, by } = req.body || {};
  const digits = normalizePhone(phone);
  if (!digits) return res.status(400).json({ error: 'bad_phone' });
  try {
    const chk = await wa.checkNumber(digits);
    if (!chk.exists) return res.status(404).json({ error: 'not_on_whatsapp', phone: digits });
    const convId = 'inbox_conv_' + digits;
    const at = nowMs();
    const msgText = String(text || '').trim() || 'السلام عليكم';
    await wa.sendText(digits, msgText);
    const existing = await store.get(convId);
    await store.put(convId, {
      ...(existing || {}),
      name: (existing && existing.name) || digits,
      phone: digits,
      ch: 'whatsapp',
      status: 'replied',
      lastText: msgText,
      lastAt: at,
      repliedBy: String(by || ''),
      repliedAt: at,
      unread: 0,
      createdAt: (existing && existing.createdAt) || at
    });
    const msgId = 'inbox_msg_' + digits + '_' + at;
    await store.put(msgId, { conv: convId, dir: 'out', text: msgText, at, by: String(by || ''), ch: 'whatsapp', sent: true });
    logger.info({ conv: convId }, 'new chat started');
    res.json({ ok: true, conv: convId, id: msgId, phone: digits });
  } catch (e) {
    logger.warn({ err: e.message }, 'new chat failed');
    res.status(500).json({ error: e.message });
  }
});

/* إرسال صورة أو ملف من التطبيق */
app.post('/api/send-media', auth, express.json({ limit: '140mb' }), async (req, res) => {
  const body = req.body || {};
  const { conv, by, data } = body;
  let fileName = body.fileName, mimetype = body.mimetype, caption = body.caption;
  if (!conv || !data) return res.status(400).json({ error: 'bad_request' });
  let buffer;
  try { buffer = Buffer.from(String(data).replace(/^data:[^,]*,/, ''), 'base64'); }
  catch (e) { return res.status(400).json({ error: 'bad_base64' }); }
  if (!buffer.length) return res.status(400).json({ error: 'empty' });
  if (buffer.length > MEDIA_MAX) return res.status(413).json({ error: 'too_large', max: MEDIA_MAX });
  const convRow = await store.get(conv);
  const phone = (convRow && convRow.phone) || conv.replace('inbox_conv_', '');
  if (!phone) return res.status(400).json({ error: 'bad_conv' });
  /* asImage=true: نبعت الصورة نفسها على واتساب (مش رابط) بكابشن.
   * الافتراضي زي ما هو: تخزين + رابط في رسالة، عشان التطبيق ما يتأثرش. */
  if (body.asImage === true) {
    try {
      const cap = String(caption || '').trim();
      const res0 = await wa.sendMedia(phone, { buffer, mimetype, fileName: fileName || 'image.jpg', caption: cap, kind: 'image' });
      const waId = (res0 && res0.key && res0.key.id) || '';
      /* نوع الرسالة الفعلي اللي واتساب استلمه (imageMessage / documentMessage) — دليل إنها خرجت صورة */
      const sentAs = Object.keys((res0 && res0.message) || {})[0] || '';
      const at = nowMs();
      const msgId = 'inbox_msg_' + phone + '_' + at;
      await Promise.all([
        store.put(msgId, { conv, dir: 'out', text: cap, at, by: String(by || ''), ch: 'whatsapp', sent: true, sentAt: at, waId, sendCount: 1, sentAs,
          media: { mimetype: mimetype || '', fileName: fileName || '', kind: 'image', size: buffer.length, inline: true } }),
        store.put(conv, { ...(convRow || {}), status: 'replied', lastText: cap || '[صورة]', lastAt: at, repliedBy: String(by || ''), repliedAt: at, unread: 0 })
      ]);
      cacheBust();
      logger.info({ conv, waId, sentAs, size: buffer.length }, 'inline image sent');
      return res.json({ ok: true, id: msgId, waId, sentAs, inline: true });
    } catch (e) {
      logger.warn({ err: e.message, conv }, 'inline image failed');
      return res.status(500).json({ error: e.message });
    }
  }
  let mediaLink = '';
  let usedFallback = false;
  try {
    const shrunk = await shrinkImage(buffer, mimetype);
    buffer = shrunk.buffer;
    mimetype = shrunk.mimetype;
    if (/^image\/jpe?g$/i.test(mimetype) && /\.(png|heic|webp)$/i.test(fileName || '')) fileName = String(fileName).replace(/\.[^.]+$/, '.jpg');
    let url;
    if (buffer.length > 5 * 1024 * 1024) {
      try { url = await uploadDrive(buffer, fileName, mimetype); }
      catch (e) { logger.warn({ err: e.message }, 'drive upload failed, using supabase'); url = await uploadMedia(buffer, mimetype, fileName); }
    } else {
      url = await uploadMedia(buffer, mimetype, fileName);
    }
    const kind = /^image\//i.test(mimetype || '') ? 'image' : (/^video\//i.test(mimetype || '') ? 'video' : 'document');
    const cap = String(caption || '').trim();
    /* بنرفع على تخزين المشروع ونبعت الرابط كرسالة من صندوق الإرسال (في الخلفية) — الطلب بيرد فورًا */
    const link = url;
    const msgText = ((cap ? cap + '\n' : '') + link).trim();
    const at = nowMs();
    const msgId = 'inbox_msg_' + phone + '_' + at;
    const media = { url: link, mimetype: mimetype || '', fileName: fileName || '', kind, size: buffer.length };
    await Promise.all([
      store.put(msgId, { conv, dir: 'out', text: msgText, at, by: String(by || ''), ch: 'whatsapp', sent: false, media }),
      outboxAdd(msgId),
      store.put(conv, { ...(convRow || {}), status: 'replied', lastText: cap || (kind === 'image' ? '[صورة]' : '[ملف] ' + (fileName || '')), lastAt: at, repliedBy: String(by || ''), repliedAt: at, unread: 0 })
    ]);
    cacheBust();
    logger.info({ conv, kind, size: buffer.length, link }, 'media stored, link queued');
    return res.json({ ok: true, id: msgId, url: link });
  } catch (e) {
    logger.warn({ err: e.message, conv }, 'media send failed');
    return res.status(500).json({ error: e.message });
  }
});

app.post('/api/reply', auth, async (req, res) => {
  const { conv, text, by } = req.body || {};
  if (!conv || !text || !String(text).trim()) return res.status(400).json({ error: 'bad_request' });
  try {
    const id = await addReply({ convId: conv, text: String(text).trim(), by: String(by || '') });
    cacheBust();
    /* نرد فورًا والتطبيق يعرض الرسالة، والإرسال لواتساب يكمّل في الخلفية */
    res.json({ ok: true, id });
    flushOutbox().catch((e) => logger.warn({ err: e.message }, 'flush after reply failed'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* فحص شبكة مؤقت: هل سيرفرات ميديا واتساب توصل من هنا؟ */
/* أسباب قطع الاتصال بواتساب (آخر ٤٠ حدث) */
/* 1.15: ريأكشنات محفوظة لمحادثة */
app.get('/api/reactions', auth, async (req, res) => {
  const conv = String(req.query.conv || '');
  if (!conv.startsWith('inbox_conv_')) return res.status(400).json({ error: 'bad_conv' });
  try {
    const out = await listMessages(conv, { limit: req.query.limit || 100 });
    const rows = (out.messages || []).filter((m) => Array.isArray(m.reactions) && m.reactions.length);
    res.setHeader('cache-control', 'no-store');
    res.json({ count: rows.length, messages: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* 1.15: ريأكشن من رقم المجمع (✅ على صورة) — للاختبار وللتعليم على المسجَّل */
app.post('/api/react', auth, async (req, res) => {
  const b = req.body || {};
  const conv = String(b.conv || '');
  const msgId = String(b.msgId || '');
  const emoji = String(b.emoji || '✅');
  if (!conv.startsWith('inbox_conv_')) return res.status(400).json({ error: 'bad_conv' });
  if (!msgId) return res.status(400).json({ error: 'bad_msgid' });
  try {
    const phonePart = conv.replace('inbox_conv_', '');
    const jid = phonePart.startsWith('g') ? phonePart.slice(1) + '@g.us' : phonePart + '@s.whatsapp.net';
    const r = await wa.sendReaction({ jid, msgId, emoji });
    res.json({ ok: true, ...r, jid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/diag', auth, async (req, res) => {
  try {
    const n = Math.max(1, Number(req.query.slot) || 1);
    const row = await store.readSealed(n === 1 ? 'wa_diag' : 'wa_diag_' + n);
    res.json({ slot: n, snapshot: wa.snapshot(), diag: row || { events: [] } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/net-check', auth, async (req, res) => {
  const targets = ['https://mmg.whatsapp.net/', 'https://web.whatsapp.com/', 'https://media-arn2-1.cdn.whatsapp.net/'];
  const out = [];
  for (const u of targets) {
    const t0 = Date.now();
    try {
      const r = await fetch(u, { method: 'GET', signal: AbortSignal.timeout(15000) });
      out.push({ url: u, status: r.status, ms: Date.now() - t0 });
    } catch (e) {
      out.push({ url: u, error: (e && (e.cause && e.cause.code || e.name || e.message)) || 'err', ms: Date.now() - t0 });
    }
  }
  res.json({ results: out });
});

/* ---------------- متابعة الإشعارات (تطبيق الأندرويد) ---------------- */
/* التطبيق بيبعت إشعارات واتساب هنا: صف لكل يوم (أرشيف دائم) + صف آخر ٣٠٠ للقراءة السريعة. */
const NOTIF_KEY = 'notif_inbox';
const NOTIF_CFG = 'notif_cfg';
const NOTIF_DAYS = 'notif_days';
const NOTIF_DAY_PREFIX = 'notif_day_';
const NOTIF_MAX = 300;
let notifChain = Promise.resolve();
let notifTokenCache = null;

/* التوكن مش متخزّن في الكود ولا في الريبو: بيتولّد مرة واحدة وبيتخزن مشفّر في sl_records.
   مينفعش يتقرأ غير بـ STAFF_TOKEN، والتطبيق بياخده في الإعدادات. */
async function notifToken() {
  if (notifTokenCache) return notifTokenCache;
  let cfg = await store.readSealed(NOTIF_CFG);
  if (!cfg || !cfg.token) {
    cfg = { token: crypto.randomBytes(18).toString('hex'), createdAt: Date.now() };
    await store.writeSealed(NOTIF_CFG, cfg);
    logger.info('notif token generated');
  }
  notifTokenCache = cfg.token;
  return notifTokenCache;
}

function safeEq(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function notifTokenOk(req) {
  const b = req.body || {};
  const t = req.get('x-notif-token') || req.query.token || b.token || '';
  if (!t) return false;
  try { return safeEq(t, await notifToken()); } catch (e) { return false; }
}

/* يوم القاهرة — الأرشيف بيتقسم بالأيام بتوقيت المجمع */
function cairoDay(ms) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(Number(ms) || Date.now()));
  } catch (e) {
    return new Date(Number(ms) || Date.now()).toISOString().slice(0, 10);
  }
}

/* كل رسالة بتتحفظ في صف اليوم (أرشيف دائم) + في آخر ٣٠٠ للقراءة السريعة */
function notifPush(entry, opts) {
  const archiveOnly = Boolean(opts && opts.archiveOnly);
  notifChain = notifChain.then(async () => {
    const day = cairoDay(entry.at || entry.ts || Date.now());
    const dayId = NOTIF_DAY_PREFIX + day;
    const dayRow = (await store.get(dayId)) || { date: day, items: [] };
    const items = Array.isArray(dayRow.items) ? dayRow.items : [];
    /* نفس الـid = نفس الرسالة: بنحدّثها في مكانها (مثلاً لما الصورة توصل بعدين) مش بنضيف واحدة جديدة */
    const at_ = items.findIndex((x) => x && x.id === entry.id);
    if (at_ >= 0) {
      items[at_] = { ...items[at_], ...entry, updatedAt: Date.now() };
      await store.put(dayId, { date: day, items, count: items.length, updatedAt: Date.now() });
    } else {
      items.push(entry);
      await store.put(dayId, { date: day, items, count: items.length, updatedAt: Date.now() });
      const idx = (await store.get(NOTIF_DAYS)) || { days: {} };
      idx.days = idx.days || {};
      idx.days[day] = items.length;
      idx.updatedAt = Date.now();
      await store.put(NOTIF_DAYS, idx);
    }
    if (archiveOnly) return;
    const row = await store.get(NOTIF_KEY);
    const recent = row && Array.isArray(row.items) ? row.items : [];
    const rAt = recent.findIndex((x) => x && x.id === entry.id);
    if (rAt >= 0) recent[rAt] = { ...recent[rAt], ...entry, updatedAt: Date.now() };
    else recent.push(entry);
    while (recent.length > NOTIF_MAX) recent.shift();
    await store.put(NOTIF_KEY, { items: recent, updatedAt: Date.now() });
  }).catch((e) => logger.error({ err: e.message }, 'notif push failed'));
  return notifChain;
}

/* بياخد توكن التطبيق مرة واحدة للتظبيط (محمي بـ STAFF_TOKEN) */
app.get('/api/notif/token', auth, async (req, res) => {
  try { res.json({ token: await notifToken() }); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/notif', async (req, res) => {
  if (!(await notifTokenOk(req))) return res.status(401).json({ error: 'unauthorized' });
  const b = req.body || {};
  const text = String(b.text || '').slice(0, 2000);
  const from = String(b.from || '').slice(0, 200);
  if (!text && !from) return res.status(400).json({ error: 'empty' });
  const at = Number(b.at) || Date.now();
  const entry = {
    id: String(b.id || '').slice(0, 80) || crypto.randomUUID(),
    app: String(b.app || '').slice(0, 60),
    line: String(b.line || '').trim().slice(0, 60) || 'المجمع',
    from,
    text,
    media: String(b.media || '').slice(0, 40),
    mediaLabel: String(b.media || '').slice(0, 40),
    ver: String(b.ver || '').slice(0, 20),
    imageState: String(b.imageState || '').slice(0, 20),
    imageSrc: String(b.imageSrc || '').slice(0, 40),
    imageNote: String(b.imageNote || '').slice(0, 40),
    imageAt: Number(b.imageAt) || 0,
    imageAttempts: Number(b.imageAttempts) || 0,
    permImages: b.permImages === true,
    imageReason: String(b.imageReason || '').slice(0, 40),
    imageSize: Number(b.imageSize) || 0,
    phone: String(b.phone || '').slice(0, 60),
    ts: Number(b.ts) || at,
    at
  };
  if (typeof b.image === 'string' && b.image.length > 200) {
    try {
      const buf = Buffer.from(b.image, 'base64');
      if (buf.length > 0 && buf.length <= 8 * 1024 * 1024) {
        const upN = await uploadMediaFull(buf, String(b.imageType || 'image/jpeg'), 'notif-' + entry.id + '.jpg');
        entry.imageUrl = upN.url;
        entry.imageBackup = upN.backup;
        entry.imagePath = upN.path;
        entry.imageBytes = buf.length;
        /* الصورة نفسها بقت في media كرابط كامل يفتح على طول */
        entry.media = entry.imageUrl;
        if (!entry.imageAt) entry.imageAt = entry.ts || at;
        if (!entry.imageSrc) entry.imageSrc = 'mediaStore';
        if (!entry.imageNote) entry.imageNote = 'آخر صورة';
      }
    } catch (e) { logger.warn({ err: e.message }, 'notif image upload failed'); }
  }
  await notifPush(entry, { archiveOnly: b.archiveOnly === true });
  res.json({ ok: true, id: entry.id, day: cairoDay(entry.at) });
});

/* أرشيف يوم كامل */
app.get('/api/inbox/day', async (req, res) => {
  if (!(await notifTokenOk(req))) return res.status(401).json({ error: 'unauthorized' });
  const day = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'bad_date' });
  try {
    const row = await store.get(NOTIF_DAY_PREFIX + day);
    let items = row && Array.isArray(row.items) ? row.items : [];
    const line = String(req.query.line || '').trim();
    if (line) items = items.filter((x) => ((x && x.line) || 'المجمع') === line);
    res.setHeader('cache-control', 'no-store');
    res.json({ date: day, line: line || '', count: items.length, items });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ترحيل مرة واحدة: لو مفيش فهرس أيام، نوزّع آخر ٣٠٠ على أيامهم */
async function seedArchiveFromRecent() {
  const idx = await store.get(NOTIF_DAYS);
  if (idx && idx.days) return;
  const row = await store.get(NOTIF_KEY);
  const recent = row && Array.isArray(row.items) ? row.items : [];
  const byDay = {};
  for (const it of recent) {
    const d = cairoDay(it.at || it.ts || Date.now());
    (byDay[d] = byDay[d] || []).push(it);
  }
  const days = {};
  for (const d of Object.keys(byDay)) {
    const dayId = NOTIF_DAY_PREFIX + d;
    const existing = await store.get(dayId);
    const items = existing && Array.isArray(existing.items) ? existing.items : [];
    for (const it of byDay[d]) {
      if (!items.some((x) => x && x.id === it.id)) items.push(it);
    }
    await store.put(dayId, { date: d, items, count: items.length, updatedAt: Date.now() });
    days[d] = items.length;
  }
  await store.put(NOTIF_DAYS, { days, updatedAt: Date.now(), seeded: true });
  logger.info({ days: Object.keys(days).length }, 'notif archive seeded from recent');
}

/* فهرس الأيام */
app.get('/api/inbox/days', async (req, res) => {
  if (!(await notifTokenOk(req))) return res.status(401).json({ error: 'unauthorized' });
  try {
    await seedArchiveFromRecent();
    const idx = await store.get(NOTIF_DAYS);
    const days = Object.entries((idx && idx.days) || {})
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    res.setHeader('cache-control', 'no-store');
    res.json({ count: days.length, days, updatedAt: (idx && idx.updatedAt) || 0 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inbox', async (req, res) => {
  if (!(await notifTokenOk(req))) return res.status(401).json({ error: 'unauthorized' });
  try {
    const row = await store.get(NOTIF_KEY);
    let items = row && Array.isArray(row.items) ? row.items : [];
    const line = String(req.query.line || '').trim();
    if (line) items = items.filter((x) => ((x && x.line) || 'المجمع') === line);
    const limit = Math.min(Math.max(Number(req.query.limit) || NOTIF_MAX, 1), NOTIF_MAX);
    res.setHeader('cache-control', 'no-store');
    res.json({ count: items.length, line: line || '', updatedAt: (row && row.updatedAt) || 0, items: items.slice(-limit) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => {
  logger.info({ port: PORT }, 'bridge listening');
  /* ping داخلي كل ٩ دقايق عشان الخدمة المجانية ما تنامش وسط رفع ميديا */
  const selfUrl = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL;
  if (selfUrl) {
    const ping = () => fetch(selfUrl.replace(/\/$/, '') + '/api/health').then((r) => r.json())
      .then((j) => logger.info({ wa: j.status, connected: j.connected }, 'keep-alive ping'))
      .catch((e) => logger.warn({ err: e.message }, 'keep-alive ping failed'));
    ping();
    setInterval(ping, 5 * 60 * 1000);
  }
});
setInterval(() => { flushOutbox().catch((e) => logger.error({ err: e.message }, 'flushOutbox failed')); }, Number(OUTBOX_POLL_MS));
