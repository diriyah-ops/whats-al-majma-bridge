/**
 * Vats Al-Majma — WhatsApp bridge + inbox API.
 * One process: linked-device WhatsApp connection, inbox REST API for the web app,
 * and the outbox poller that sends staff replies from the complex number.
 */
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
  OUTBOX_POLL_MS = 3000
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) { console.error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing'); process.exit(1); }
if (!STAFF_TOKEN) { console.error('STAFF_TOKEN missing'); process.exit(1); }

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const store = makeStore(supabase, logger);
const nowMs = () => Date.now();

/* ---------------- inbox storage ---------------- */

async function saveIncoming({ phone, name, text, at, lid }) {
  const convId = 'inbox_conv_' + phone;
  const existing = await store.get(convId);
  const d = existing || {};
  await store.put(convId, {
    name: d.name || name || phone,
    phone,
    lid: lid || d.lid || '',
    ch: 'whatsapp',
    status: 'new',
    lastText: text,
    lastAt: at,
    repliedBy: d.repliedBy || '',
    repliedAt: d.repliedAt || 0,
    createdAt: d.createdAt || at
  });
  await store.put('inbox_msg_' + phone + '_' + at, { conv: convId, dir: 'in', text, at, by: '', ch: 'whatsapp', sent: true });
  logger.info({ phone, chars: text.length }, 'incoming saved');
}

async function listConversations() {
  const rows = await store.list('inbox_conv_');
  return rows.map((r) => ({
    id: r.id, name: (r.data && r.data.name) || (r.data && r.data.phone) || '', phone: (r.data && r.data.phone) || '',
    ch: 'whatsapp', status: (r.data && r.data.status) || 'new', lastText: (r.data && r.data.lastText) || '',
    lastAt: Number((r.data && r.data.lastAt) || 0), repliedBy: (r.data && r.data.repliedBy) || '',
    repliedAt: Number((r.data && r.data.repliedAt) || 0), createdAt: Number((r.data && r.data.createdAt) || 0)
  })).sort((a, b) => b.lastAt - a.lastAt);
}

async function listMessages(convId) {
  const rows = await store.list('inbox_msg_', { conv: convId });
  return rows.map((r) => ({
    id: r.id, conv: r.data.conv, dir: r.data.dir, text: r.data.text, at: Number(r.data.at) || 0,
    by: r.data.by || '', ch: 'whatsapp'
  })).sort((a, b) => a.at - b.at);
}

async function addReply({ convId, text, by }) {
  const at = nowMs();
  const phone = convId.replace('inbox_conv_', '');
  const msgId = 'inbox_msg_' + phone + '_' + at;
  await store.put(msgId, { conv: convId, dir: 'out', text, at, by, ch: 'whatsapp', sent: false });
  const conv = await store.get(convId);
  await store.put(convId, { ...(conv || {}), status: 'replied', lastText: text, lastAt: at, repliedBy: by, repliedAt: at });
  return msgId;
}

/* ---------------- whatsapp ---------------- */

const wa = createWa({
  store,
  logger,
  onIncoming: (m) => saveIncoming(m).catch((e) => logger.error({ err: e.message }, 'saveIncoming failed'))
});

async function flushOutbox() {
  const { data, error } = await supabase.from('sl_records').select('id,data')
    .like('id', 'inbox_msg_%')
    .eq('data->>dir', 'out')
    .or('data->>sent.is.null,data->>sent.eq.false')
    .limit(20);
  if (error) { logger.error({ err: error.message }, 'outbox read failed'); return; }
  const rows = (data || []).map((r) => ({ id: r.id, data: r.data }));
  for (const row of rows) {
    const conv = await store.get(row.data.conv);
    const phone = conv && conv.phone;
    if (!phone) continue;
    try {
      await wa.sendText(phone, row.data.text);
      await store.put(row.id, { ...row.data, sent: true, sentAt: nowMs() });
      logger.info({ conv: row.data.conv }, 'reply sent');
    } catch (e) {
      logger.warn({ err: e.message, conv: row.data.conv }, 'reply send failed — will retry');
    }
  }
}

/* ---------------- api ---------------- */

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'content-type,x-staff-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const auth = (req, res, next) => {
  if (req.get('x-staff-token') !== STAFF_TOKEN) return res.status(401).json({ error: 'unauthorized' });
  next();
};

app.get('/api/health', (req, res) => res.json({ ok: true, ...wa.snapshot() }));
app.get('/api/status', auth, (req, res) => res.json(wa.snapshot()));
app.get('/api/qr', auth, (req, res) => { const s = wa.snapshot(); res.json({ status: s.status, connected: s.connected, number: s.number, qr: s.qr, qrAt: s.qrAt, pairCode: s.pairCode, pairAt: s.pairAt }); });
app.get('/api/pairing', auth, (req, res) => {
  const s = wa.snapshot();
  const ageSec = s.pairAt ? Math.round((Date.now() - s.pairAt) / 1000) : null;
  res.json({ status: s.status, connected: s.connected, number: s.number, phone: s.pairPhone, code: s.pairCode, pairError: s.pairError || '', ageSec, expiresInSec: s.pairAt ? Math.max(0, 90 - ageSec) : null });
});
app.post('/api/pairing/restart', auth, async (req, res) => {
  const s = await wa.requestNewPairingCode();
  res.json({ status: s.status, code: s.pairCode, phone: s.pairPhone, pairError: s.pairError || '' });
});
app.post('/api/logout', auth, async (req, res) => { await wa.logout(); res.json({ ok: true }); });

app.get('/api/conversations', auth, async (req, res) => {
  try { res.json({ conversations: await listConversations() }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/messages', auth, async (req, res) => {
  const conv = String(req.query.conv || '');
  if (!conv.startsWith('inbox_conv_')) return res.status(400).json({ error: 'bad_conv' });
  try { res.json({ messages: await listMessages(conv) }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/reply', auth, async (req, res) => {
  const { conv, text, by } = req.body || {};
  if (!conv || !text || !String(text).trim()) return res.status(400).json({ error: 'bad_request' });
  try {
    const id = await addReply({ convId: conv, text: String(text).trim(), by: String(by || '') });
    await flushOutbox();
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => logger.info({ port: PORT }, 'bridge listening'));
setInterval(() => { flushOutbox().catch((e) => logger.error({ err: e.message }, 'flushOutbox failed')); }, Number(OUTBOX_POLL_MS));
