/**
 * Vats Al-Majma — WhatsApp bridge + inbox API.
 * One process: linked-device WhatsApp connection, inbox REST API for the web app,
 * and the outbox poller that sends staff replies from the complex number.
 */
import express from 'express';
import pino from 'pino';
import { createClient } from '@supabase/supabase-js';
import { createWa } from './wa.js';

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
const nowMs = () => Date.now();

/* ---------------- inbox storage ---------------- */

async function saveIncoming({ phone, name, text, at }) {
  const convId = 'inbox_conv_' + phone;
  const { data: existing } = await supabase.from('inbox_conversations').select('*').eq('id', convId).maybeSingle();
  const row = {
    id: convId,
    name: (existing && existing.name) || name || phone,
    phone,
    ch: 'whatsapp',
    status: 'new',
    last_text: text,
    last_at: at,
    replied_by: (existing && existing.replied_by) || '',
    replied_at: (existing && existing.replied_at) || 0,
    created_at: (existing && existing.created_at) || at
  };
  const { error: cErr } = await supabase.from('inbox_conversations').upsert(row, { onConflict: 'id' });
  if (cErr) logger.error({ err: cErr.message }, 'conversation upsert failed');

  const msgId = 'inbox_msg_' + convId.replace('inbox_conv_', '') + '_' + at;
  const { error: mErr } = await supabase.from('inbox_messages').upsert({
    id: msgId, conv: convId, dir: 'in', text, at, by: '', ch: 'whatsapp', sent: true, sent_at: at
  }, { onConflict: 'id' });
  if (mErr) logger.error({ err: mErr.message }, 'incoming message insert failed');
  logger.info({ phone, chars: text.length }, 'incoming saved');
}

async function listConversations() {
  const { data, error } = await supabase.from('inbox_conversations').select('*').order('last_at', { ascending: false }).limit(200);
  if (error) throw new Error(error.message);
  return (data || []).map((r) => ({
    id: r.id, name: r.name || r.phone, phone: r.phone, ch: r.ch || 'whatsapp', status: r.status || 'new',
    lastText: r.last_text || '', lastAt: Number(r.last_at) || 0, repliedBy: r.replied_by || '',
    repliedAt: Number(r.replied_at) || 0, createdAt: Number(r.created_at) || 0
  }));
}

async function listMessages(convId) {
  const { data, error } = await supabase.from('inbox_messages').select('*').eq('conv', convId).order('at', { ascending: true }).limit(500);
  if (error) throw new Error(error.message);
  return (data || []).map((r) => ({ id: r.id, conv: r.conv, dir: r.dir, text: r.text, at: Number(r.at) || 0, by: r.by || '', ch: r.ch || 'whatsapp' }));
}

async function addReply({ convId, text, by }) {
  const at = nowMs();
  const msgId = 'inbox_msg_' + convId.replace('inbox_conv_', '') + '_' + at;
  const { error } = await supabase.from('inbox_messages').insert({
    id: msgId, conv: convId, dir: 'out', text, at, by, ch: 'whatsapp', sent: false
  });
  if (error) throw new Error(error.message);
  const { error: cErr } = await supabase.from('inbox_conversations').update({
    status: 'replied', last_text: text, last_at: at, replied_by: by, replied_at: at
  }).eq('id', convId);
  if (cErr) logger.error({ err: cErr.message }, 'conversation status update failed');
  return msgId;
}

/* ---------------- whatsapp ---------------- */

const wa = createWa({
  supabase,
  logger,
  onIncoming: (m) => saveIncoming(m).catch((e) => logger.error({ err: e.message }, 'saveIncoming failed'))
});

async function flushOutbox() {
  const { data, error } = await supabase.from('inbox_messages').select('*').eq('dir', 'out').eq('sent', false).order('at').limit(20);
  if (error) { logger.error({ err: error.message }, 'outbox read failed'); return; }
  for (const row of data || []) {
    const { data: conv } = await supabase.from('inbox_conversations').select('phone').eq('id', row.conv).maybeSingle();
    const phone = conv && conv.phone;
    if (!phone) continue;
    try {
      await wa.sendText(phone, row.text);
      await supabase.from('inbox_messages').update({ sent: true, sent_at: nowMs() }).eq('id', row.id);
      logger.info({ conv: row.conv }, 'reply sent');
    } catch (e) {
      logger.warn({ err: e.message, conv: row.conv }, 'reply send failed — will retry');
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
  res.json({ status: s.status, connected: s.connected, number: s.number, phone: s.pairPhone, code: s.pairCode, ageSec, expiresInSec: s.pairAt ? Math.max(0, 90 - ageSec) : null });
});
app.post('/api/pairing/restart', auth, async (req, res) => {
  const s = await wa.requestNewPairingCode();
  res.json({ status: s.status, code: s.pairCode, phone: s.pairPhone });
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
