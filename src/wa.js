/**
 * WhatsApp connection (linked device) for the complex number.
 * QR is exposed through the API; the session lives in Supabase.
 */
import * as baileys from 'baileys';
import { useStoreAuthState } from './supabase-auth-state.js';

const makeWASocket = baileys.default || baileys.makeWASocket;
const downloadMediaMessage = baileys.downloadMediaMessage;
const { DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, Browsers } = baileys;

const norm = (s) => String(s || '').replace(/[^0-9]/g, '');

/* --- رقم المرسل الحقيقي بدل معرّف LID ---
 * واتساب بقى يبعت رسايل الـDM بمعرّف @lid. الرقم الحقيقي (PN) بييجي في
 * remoteJidAlt / senderPn، ولو مش موجود بنحلّه من lidMapping أو من الخريطة المحفوظة. */
const LID_PREFIX = 'inbox_lid_';

function jidPhone(j) {
  const s = String(j || '');
  if (!s) return '';
  if (s.endsWith('@s.whatsapp.net')) return norm(s.split('@')[0]);
  if (s.includes('@')) return '';           // @lid / @g.us / @broadcast مش رقم
  return norm(s);
}

export async function resolveSender(sock, m, store, logger) {
  const k = (m && m.key) || {};
  const jid = String(k.remoteJid || '');
  const isLidJid = jid.endsWith('@lid');

  // 1) الرقم من حقول الـPN اللي بتيجي مع الرسالة
  let pn = jidPhone(k.senderPn) || jidPhone(k.participantPn) || jidPhone(k.remoteJidAlt) || jidPhone(k.participantAlt);
  if (!pn && !isLidJid) pn = jidPhone(jid);

  const lid = isLidJid ? norm(jid.split('@')[0]) : norm(k.senderLid || '');
  if (pn) {
    if (lid) { try { await store.put(LID_PREFIX + lid, { lid, phone: pn, at: Date.now() }); } catch {} }
    return { phone: pn, lid, resolved: 'pn' };
  }
  if (!lid) return { phone: '', lid: '', resolved: 'none' };

  // 2) خريطة محفوظة من قبل
  try {
    const cached = await store.get(LID_PREFIX + lid);
    if (cached && cached.phone) return { phone: String(cached.phone), lid, resolved: 'cache' };
  } catch {}

  // 3) حل الـLID من signalRepository، وبعدها من الـcontacts
  try {
    const map = sock && sock.signalRepository && sock.signalRepository.lidMapping;
    if (map && typeof map.getPNForLID === 'function') {
      const found = await map.getPNForLID(isLidJid ? jid : lid + '@lid');
      const num = jidPhone(found);
      if (num) {
        try { await store.put(LID_PREFIX + lid, { lid, phone: num, at: Date.now() }); } catch {}
        return { phone: num, lid, resolved: 'lidMapping' };
      }
    }
  } catch (e) { logger && logger.warn({ err: e.message, lid }, 'getPNForLID failed'); }

  try {
    const contacts = (sock && sock.store && sock.store.contacts) || {};
    for (const [cid, c] of Object.entries(contacts)) {
      if (c && c.lid && norm(c.lid) === lid && jidPhone(cid)) {
        const num = jidPhone(cid);
        try { await store.put(LID_PREFIX + lid, { lid, phone: num, at: Date.now() }); } catch {}
        return { phone: num, lid, resolved: 'contacts' };
      }
    }
  } catch {}

  logger && logger.warn({ lid }, 'LID could not be resolved to a phone number');
  return { phone: lid, lid, resolved: 'lid-only' };
}

function createSlot({ slot, store, logger, onIncoming, onGroupIncoming, onAlert, onReaction }) {
  const PAIR_PHONE = (process.env.WA_PHONE || '').replace(/[^0-9]/g, '');

  const state = {
    slot,
    sock: null,
    status: 'starting',      // starting | pairing | qr | connected | disconnected | logged_out
    qrDataUrl: '',
    qrAt: 0,
    pairCode: '',
    pairAt: 0,
    me: '',
    lastError: '',
    lastCloseAt: 0,
    lastCloseCode: '',
    pairedAt: 0,
    startedAt: Date.now()
  };

  let auth = null;
  let reconnectTimer = null;
  let stopped = false;
  let wantPair = false;        // request a pairing code only when asked (never automatically)
  let reconnectAttempts = 0;   // exponential backoff so we never hammer WhatsApp

  /* --- رصد تلقائي للجلسة (2026-12-25) ---
   * لو الجلسة وقعت (401 / logged out): نمسح الاعتماد الميت ونطلب كود ربط جديد
   * لوحدنا، ونجدّده كل ٤٥ ثانية عشان أي قارئ لـ/api/status يلاقي كود صالح.
   * مفيش أي رسالة بتتبعت للمستخدم من هنا. */
  const AUTO_PAIR = String(process.env.WA_AUTO_PAIR || '1') !== '0';
  const AUTO_PAIR_FAST_MS = 45000;
  const AUTO_PAIR_SLOW_MS = 300000;
  const AUTO_PAIR_FAST_TRIES = 12;
  const autoPair = { busy: false, attempts: 0, nextAt: 0, lastAt: 0, note: '', lastCode: '' };

  let downSince = 0;                 // أول لحظة الجلسة بقت مش متصلة
  const DOWN_GRACE_MS = 6 * 60000;   // بعد ٦ دقايق قطع متواصل نعتبرها ميتة

  function sessionDown() {
    if (state.status === 'connected') { downSince = 0; return false; }
    if (!downSince) downSince = Date.now();
    if (state.status === 'logged_out') return true;
    if (String(state.lastError || '') === '401') return true;
    /* 428/440/515 متكررة من غير ما الاتصال يفتح = الجلسة بقت تالفة */
    const stuck = /^(428|440|515)$/.test(String(state.lastError || ''));
    return stuck && (Date.now() - downSince) > DOWN_GRACE_MS;
  }

  let autoPausedUntil = 0;   /* 1.18: إيقاف مؤقت لمحاولات الربط التلقائي (عشان rate-limit واتساب) */

  async function autoPairTick() {
    if (!AUTO_PAIR || stopped || autoPair.busy) return;
    if (Date.now() < autoPausedUntil) return;
    /* جلسة اتطلب لها كود: نفضل نجدده (كل ~٦٠ ثانية) لحد ما تتصل أو تنتهي المدة */
    if (slot !== 1 && Date.now() < pairKeepUntil) {
      if (state.status === 'connected') { pairKeepUntil = 0; return; }
      const ageSec = state.pairAt ? (Date.now() - state.pairAt) / 1000 : 999;
      /* ما نلمسش السوكيت ٣ دقايق بعد إصدار الكود عشان اللي بيدخله يلحق يكمّل الربط */
      if (state.status === 'pairing' && ageSec < 180) return;
      autoPair.busy = true;
      try { await requestNewPairingCode(); } catch (e) {} finally { autoPair.busy = false; }
      return;
    }
    if (!sessionDown()) { if (autoPair.attempts) { autoPair.attempts = 0; autoPair.nextAt = 0; } return; }
    /* ما نلمسش السوكيت طول ما فيه كود لسه ممكن حد يدخله (دقيقتين) */
    const fresh = state.status === 'pairing' && state.pairAt && (Date.now() - state.pairAt) < 120000;
    if (fresh) return;
    if (autoPair.nextAt && Date.now() < autoPair.nextAt) return;
    autoPair.busy = true;
    autoPair.attempts += 1;
    autoPair.lastAt = Date.now();
    autoPair.nextAt = Date.now() + (autoPair.attempts <= AUTO_PAIR_FAST_TRIES ? AUTO_PAIR_FAST_MS : AUTO_PAIR_SLOW_MS);
    try {
      /* 1.17: ممنوع مسح اعتماد اتسجل قريب — المسح كان بيحرق الجلسة الجديدة ويخلي واتساب يرفضها 401 للأبد */
      const freshPaired = state.pairedAt && (Date.now() - state.pairedAt) < 30 * 60 * 1000;
      if (autoPair.attempts === 1 && !freshPaired && autoPair.attempts >= 1) {
        autoPair.note = 'clearing dead creds';
        try { if (state.sock) state.sock.end(undefined); } catch (e) {}
        try { if (auth) await auth.clear(); } catch (e) {}
        state.me = '';
      }
      const s = await requestNewPairingCode();
      autoPair.lastCode = s.pairCode || '';
      autoPair.note = s.pairCode ? ('code issued ' + new Date().toISOString()) : ('no code: ' + (s.pairError || s.status));
      logger.warn({ code: s.pairCode || '', err: s.pairError || '', attempt: autoPair.attempts }, 'auto pairing attempt');
      if (s.pairCode) {
        diagAdd({ ts: Date.now(), code: 'AUTOPAIR', reason: 'code issued', paired: false, attempt: autoPair.attempts }).catch(() => {});
        if (process.env.ALERT_WEBHOOK_URL) {
          try {
            await fetch(process.env.ALERT_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ event: 'wa_pairing_code', phone: PAIR_PHONE, code: s.pairCode, at: Date.now() }) });
          } catch (e) { logger.warn({ err: e.message }, 'pairing webhook failed'); }
        }
      }
    } catch (e) {
      autoPair.note = 'failed: ' + e.message;
      logger.error({ err: e.message }, 'auto pairing failed');
    } finally { autoPair.busy = false; }
  }

  function pairingInfo() {
    const ageSec = state.pairAt ? Math.round((Date.now() - state.pairAt) / 1000) : null;
    return {
      creds: (() => { try { return auth ? auth.meta() : null; } catch (e) { return null; } })(),
      pairedAt: state.pairedAt || 0,
      needed: state.status !== 'connected',
      auto: AUTO_PAIR,
      status: state.status,
      phone: PAIR_PHONE,
      code: state.pairCode || '',
      ageSec,
      expiresInSec: ageSec == null ? null : Math.max(0, 90 - ageSec),
      autoAttempts: autoPair.attempts,
      autoNote: autoPair.note,
      lastCodeAt: autoPair.lastAt || null,
      nextRefreshInSec: autoPair.nextAt ? Math.max(0, Math.round((autoPair.nextAt - Date.now()) / 1000)) : 0,
      pairError: state.pairError || '',
      autoPausedForSec: autoPausedUntil > Date.now() ? Math.round((autoPausedUntil - Date.now()) / 1000) : 0
    };
  }

  /* سجل أسباب قطع الاتصال (آخر ٤٠ حدث) — مشفّر في sl_records، عشان نعرف أكبر سبب للوقوع */
  const DIAG_ID = slot === 1 ? 'wa_diag' : 'wa_diag_' + slot;
  let diagEvents = [];
  let diagLoaded = false;
  async function diagLoad() {
    if (diagLoaded) return;
    diagLoaded = true;
    try {
      const row = await store.readSealed(DIAG_ID);
      if (row && Array.isArray(row.events)) diagEvents = row.events.slice(-40);
    } catch (e) {}
  }
  async function diagAdd(ev) {
    await diagLoad();
    diagEvents.push(ev);
    if (diagEvents.length > 40) diagEvents = diagEvents.slice(-40);
    try { await store.writeSealed(DIAG_ID, { events: diagEvents, updatedAt: Date.now() }); } catch (e) {}
  }

  async function connect() {
    if (stopped) return;
    /* الجلسات ٢..٤ مش بتفتح ولا بتعمل QR لوحدها قبل ما يكون ليها اعتماد أو حد يطلب كود */
    if (slot !== 1 && !wantPair) {
      try {
        const saved = await store.readSealed(slot === 1 ? 'wa_auth_creds' : 'wa_auth_creds_' + slot);
        if (!saved) { state.status = 'idle'; return; }
      } catch (e) {}
    }
    /* إصلاح 2026-12-18: اقفل الاتصال القديم وامنع مؤقت إعادة الاتصال قبل فتح واحد جديد.
     * من غير كده كان بيبقى فيه اتصالين على نفس الجلسة، وواتساب يرفضهم بالتناوب (440). */
    clearTimeout(reconnectTimer);
    const prevSock = state.sock;
    state.sock = null;
    try { if (prevSock) prevSock.end(undefined); } catch {}
    auth = await useStoreAuthState(store, logger, slot);
    let version;
    try { ({ version } = await fetchLatestBaileysVersion()); } catch { version = undefined; }

    const sock = makeWASocket({
      version,
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
      logger,
      printQRInTerminal: false,
      /* 1.16: بصمة جهاز مختلفة لكل سلوت — نفس البصمة كانت بتخلي واتساب يعتبر السلوتين نفس الجهاز ويطرد التاني بـ401.
       * slot1 بيفضل على بصمته القديمة بالظبط عشان جلسته الحالية ما تتلمسش. */
      browser: Browsers ? (slot === 1 ? Browsers.ubuntu('Chrome') : Browsers.ubuntu('Chrome ' + slot)) : ['Al-Majma', 'Chrome', String(slot)],
      markOnline: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false
    });
    state.sock = sock;

    sock.ev.on('creds.update', auth.saveCreds);
    if (PAIR_PHONE && wantPair) setTimeout(() => askPairingCode(), 6000);

    // ربط بكود من الموبايل بدل مسح QR
    let pairRequested = false;
    const askPairingCode = async (attempt = 1) => {
      if (pairRequested) return;
      pairRequested = true;
      try {
        const raw = await sock.requestPairingCode(PAIR_PHONE);
        state.pairCode = String(raw || '').replace(/[^0-9A-Z]/gi, '').replace(/(.{4})(.{4})/, '$1-$2');
        state.pairAt = Date.now();
        state.pairError = '';
        wantPair = false;
        state.status = 'pairing';
        logger.info({ code: state.pairCode }, 'pairing code issued');
      } catch (e) {
        pairRequested = false;
        wantPair = false;
        state.pairError = e.message;
        logger.error({ err: e.message, attempt }, 'requestPairingCode failed');
      }
    };

    sock.ev.on('connection.update', async (u) => {
      /* اتصال قديم اتستبدل: أحداثه تتجاهل عشان ما تفتحش اتصال تاني بالتوازي */
      if (state.sock !== sock) return;
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        const QRCode = (await import('qrcode')).default;
        state.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        state.qrAt = Date.now();
        if (state.status !== 'pairing') state.status = 'qr';
      }
      if (connection === 'open') {
        reconnectAttempts = 0;
        try { if (auth && auth.state && auth.state.creds && auth.state.creds.registered && !state.pairedAt) state.pairedAt = Date.now(); } catch (e) {}
        state.status = 'connected';
        state.qrDataUrl = '';
        state.pairCode = '';
        state.me = norm(sock.user && sock.user.id);
        state.lastError = '';
        logger.info({ me: state.me }, 'whatsapp connected');
      }
      if (connection === 'close') {
        const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
        const reason = String((lastDisconnect && lastDisconnect.error && lastDisconnect.error.message) || '');
        state.status = 'disconnected';
        state.lastError = String(code || reason || '');
        diagAdd({
          ts: Date.now(),
          code: Number(code) || 0,
          reason: String(reason).slice(0, 160),
          paired: Boolean(state.me || (auth && auth.state && auth.state.creds && auth.state.creds.registered)),
          attempt: reconnectAttempts + 1
        }).catch(() => {});
        state.lastCloseAt = Date.now();
        state.lastCloseCode = String(code || reason || '');
        if (typeof onAlert === 'function') {
          try { onAlert({ code: Number(code) || 0, reason: String(reason).slice(0, 160), at: Date.now(), me: state.me }); } catch (e) {}
        }
        const qrEnded = /QR refs attempts ended/i.test(reason);
        // After a successful pairing the QR generator may still fire; that is not a logout.
        if (qrEnded && (state.me || auth.state.creds.registered)) {
          logger.warn('qr window ended after pairing — keeping session and reconnecting');
        } else if (code === DisconnectReason.loggedOut || code === 401) {
          // Never wipe a freshly paired session on the first 401 — retry once, then clear.
          if (!state.me && !auth.state.creds.registered) {
            state.status = 'logged_out';
            await auth.clear();
            logger.warn('whatsapp logged out — session cleared');
            return;
          }
          state.status = 'logged_out';
          logger.warn('whatsapp reported 401 on a paired session — keeping credentials for one retry');
        }
        if (!stopped) {
          clearTimeout(reconnectTimer);
          reconnectAttempts += 1;
          /* exponential backoff: 15s, 30s, 60s, 120s, وبعدها 180s كحد أقصى */
          /* 515 = restart required بعد الربط — إعادة اتصال سريعة مش backoff */
          const waitMs = Number(code) === 515 ? 2000 : Math.min(180000, 15000 * Math.pow(2, Math.max(0, reconnectAttempts - 1)));
          reconnectTimer = setTimeout(() => { connect().catch((e) => logger.error({ err: e.message }, 'reconnect failed')); }, waitMs);
        }
      }
    });

    // خرائط LID → الرقم الحقيقي من دفتر جهات الواتساب نفسه
    const saveContacts = async (contacts) => {
      for (const c of contacts || []) {
        try {
          const lid = norm(c && c.lid);
          const pn = jidPhone(c && (c.id || c.jid));
          if (lid && pn) await store.put(LID_PREFIX + lid, { lid, phone: pn, at: Date.now(), src: 'contacts' });
        } catch {}
      }
    };
    sock.ev.on('contacts.upsert', (cs) => saveContacts(cs).catch(() => {}));
    sock.ev.on('contacts.update', (cs) => saveContacts(cs).catch(() => {}));
    sock.ev.on('messaging-history.set', ({ contacts }) => saveContacts(contacts).catch(() => {}));

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages || []) {
        try {
          /* 1.15: الريأكشن (✅ مثلاً) — كان بيتجاهل خالص، دلوقتي بيتسجل */
          if (m.message && m.message.reactionMessage) {
            const rm = m.message.reactionMessage;
            const targetId = rm.key && rm.key.id;
            if (targetId && typeof onReaction === 'function') {
              const jidR = m.key.remoteJid || (rm.key && rm.key.remoteJid) || '';
              const isGroupR = String(jidR).endsWith('@g.us');
              let whoR = { phone: '' };
              try { whoR = await resolveSender(sock, m, store, logger); } catch (e) {}
              try {
                await onReaction({
                  targetId: String(targetId),
                  emoji: String(rm.text || ''),
                  fromMe: Boolean(m.key.fromMe),
                  phone: whoR.phone || jidPhone(jidR) || '',
                  name: (m.pushName || '').trim(),
                  groupJid: isGroupR ? String(jidR).split('@')[0] : '',
                  jid: String(jidR),
                  at: Number(rm.senderTimestampMs) || Number(m.messageTimestamp || 0) * 1000 || Date.now()
                });
              } catch (e) { logger.error({ err: e.message }, 'reaction handling failed'); }
            }
            continue;
          }
          if (!m.message || m.key.fromMe) continue;
          const jid = m.key.remoteJid || '';
          if (jid === 'status@broadcast' || (jid.endsWith('@broadcast') && !jid.endsWith('@g.us'))) continue;
          const isGroup = jid.endsWith('@g.us');
          let text = extractText(m.message);
          const media = pickMedia(m.message);
          if (!text && !media) continue;
          if (media) {
            try {
              const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
              if (buf && buf.length) { media.buffer = buf; media.size = buf.length; }
            } catch (e) { logger.warn({ err: e.message }, 'media download failed'); }
            if (!text) text = media.kind === 'image' ? '[صورة]' : '[مرفق]';
          }
          if (isGroup) {
            /* 1.14: رسائل الجروبات — المرسل هو participant مش remoteJid */
            const pkey = {
              remoteJid: m.key.participant || '',
              senderPn: m.key.participantPn || m.key.senderPn,
              remoteJidAlt: m.key.participantAlt || m.key.remoteJidAlt
            };
            let gwho = { phone: '', lid: '' };
            try { gwho = await resolveSender(sock, { key: pkey }, store, logger); } catch (e) {}
            const gid = String(jid).split('@')[0];
            const gname = await groupSubject(sock, jid);
            try {
              await onGroupIncoming({
                groupJid: gid,
                groupName: gname,
                phone: gwho.phone || '',
                lid: gwho.lid || '',
                name: (m.pushName || '').trim(),
                text,
                media: media && media.buffer ? media : null,
                at: Number(m.messageTimestamp || Date.now() / 1000) * 1000,
                id: m.key.id
              });
            } catch (e) { logger.error({ err: e.message }, 'group incoming failed'); }
            continue;
          }
          const who = await resolveSender(sock, m, store, logger);
          if (!who.phone) continue;
          if (who.resolved === 'lid-only') logger.warn({ lid: who.lid }, 'saving message with LID as phone (unresolved)');
          await onIncoming({
            phone: who.phone,
            lid: who.lid,
            resolved: who.resolved,
            name: (m.pushName || '').trim(),
            text,
            media: media && media.buffer ? media : null,
            at: Number(m.messageTimestamp || Date.now() / 1000) * 1000,
            id: m.key.id
          });
        } catch (e) {
          logger.error({ err: e.message }, 'incoming message failed');
        }
      }
    });
  }

  /* اسم الجروب مع كاش ٦ ساعات */
  const GRP_PREFIX = 'grp_meta_';
  async function groupSubject(sock, jid) {
    const gid = String(jid).split('@')[0];
    try {
      const row = await store.get(GRP_PREFIX + gid);
      if (row && row.subject && Date.now() - (row.at || 0) < 6 * 3600 * 1000) return row.subject;
    } catch (e) {}
    try {
      const md = await sock.groupMetadata(jid);
      const subject = (md && md.subject) || '';
      if (subject) { try { await store.put(GRP_PREFIX + gid, { subject, at: Date.now() }); } catch (e) {} }
      return subject || gid;
    } catch (e) { return gid; }
  }

  /* تشخيص: الرد الخام لاستعلام الجروبات */
  async function debugGroups() {
    if (!state.sock || state.status !== 'connected') throw new Error('whatsapp_not_connected');
    const out = { at: Date.now(), me: state.me };
    try {
      const res = await state.sock.query({
        tag: 'iq',
        attrs: { to: '@g.us', xmlns: 'w:g2', type: 'get' },
        content: [{ tag: 'participating', attrs: {}, content: [{ tag: 'participants', attrs: {} }, { tag: 'description', attrs: {} }] }]
      });
      out.raw = JSON.stringify(res).slice(0, 6000);
    } catch (e) { out.err = String((e && e.message) || e); }
    try {
      const all = await state.sock.groupFetchAllParticipating();
      out.fetchCount = Object.keys(all || {}).length;
    } catch (e) { out.fetchErr = String((e && e.message) || e); }
    return out;
  }

  /* كل الجروبات اللي الرقم عضو فيها */
  async function listGroups() {
    if (!state.sock || state.status !== 'connected') throw new Error('whatsapp_not_connected');
    const all = await state.sock.groupFetchAllParticipating();
    const out = Object.entries(all || {}).map(([jid, g]) => ({
      jid,
      id: String(jid).split('@')[0],
      name: (g && g.subject) || '',
      participants: Array.isArray(g && g.participants) ? g.participants.length : 0,
      announce: Boolean(g && g.announce)
    }));
    for (const g of out) { try { await store.put(GRP_PREFIX + g.id, { subject: g.name, at: Date.now() }); } catch (e) {} }
    return out.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar'));
  }

  /* نوع المرفق + اسمه من الرسالة الواردة */
  function pickMedia(msg) {
    if (!msg) return null;
    const im = msg.imageMessage;
    if (im) return { kind: 'image', mimetype: im.mimetype || 'image/jpeg', fileName: 'image.jpg', caption: im.caption || '' };
    const doc = msg.documentMessage;
    if (doc) return { kind: 'document', mimetype: doc.mimetype || 'application/octet-stream', fileName: doc.fileName || 'file', caption: doc.caption || '' };
    const vid = msg.videoMessage;
    if (vid) return { kind: 'video', mimetype: vid.mimetype || 'video/mp4', fileName: 'video.mp4', caption: vid.caption || '' };
    const aud = msg.audioMessage;
    if (aud) return { kind: 'audio', mimetype: aud.mimetype || 'audio/ogg', fileName: 'audio.ogg', caption: '' };
    return null;
  }

  function extractText(msg) {
    if (!msg) return '';
    if (msg.conversation) return msg.conversation;
    if (msg.extendedTextMessage && msg.extendedTextMessage.text) return msg.extendedTextMessage.text;
    const media = msg.imageMessage || msg.videoMessage || msg.documentMessage || msg.audioMessage;
    if (media) return media.caption || '[مرفق]';
    if (msg.buttonsResponseMessage) return msg.buttonsResponseMessage.selectedDisplayText || '';
    if (msg.listResponseMessage) return msg.listResponseMessage.title || '';
    if (msg.reactionMessage) return '';
    return '';
  }

  /* هل الرقم ده على واتساب؟ بيرجّع الـ jid الحقيقي لو موجود */
  async function checkNumber(phone) {
    if (!state.sock || state.status !== 'connected') throw new Error('whatsapp_not_connected');
    const digits = norm(phone);
    if (!digits || digits.length < 8) return { exists: false };
    const res = await state.sock.onWhatsApp(digits + '@s.whatsapp.net');
    const hit = Array.isArray(res) ? res.find((x) => x && x.exists) : null;
    if (!hit) return { exists: false };
    return { exists: true, jid: hit.jid || digits + '@s.whatsapp.net', phone: digits };
  }

  /* إرسال صورة أو ملف من رقم المجمع */
  async function sendMedia(phone, { buffer, mimetype = 'application/octet-stream', fileName = 'file', caption = '', kind = '' } = {}) {
    if (!state.sock || state.status !== 'connected') throw new Error('whatsapp_not_connected');
    const jid = norm(phone) + '@whatsapp.net';
    const isImage = kind === 'image' || /^image\//i.test(mimetype);
    const isVideo = kind === 'video' || /^video\//i.test(mimetype);
    const isAudio = kind === 'audio' || /^audio\//i.test(mimetype);
    const payload = isImage ? { image: buffer, mimetype, caption: caption || undefined }
      : isVideo ? { video: buffer, mimetype, caption: caption || undefined }
      : isAudio ? { audio: buffer, mimetype, ptt: false }
      : { document: buffer, mimetype, fileName, caption: caption || undefined };
    /* ٣ محاولات بفاصل تصاعدي، وبعدها نحاول نبعتها كملف لو الصورة فشلت */
    const errors = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { return await state.sock.sendMessage(jid, payload, { mediaUploadTimeoutMs: 180000 }); }
      catch (e) {
        errors.push('try' + attempt + ':' + String((e && e.message) || e));
        const msg = String((e && e.message) || '');
        const retriable = /timed out|ETIMEDOUT|timeout|ECONNRESET|Connection Closed|closed/i.test(msg);
        if (attempt === 3 || !retriable) break;
        await new Promise((r) => setTimeout(r, attempt * 3000));
      }
    }
    /* مسار بديل: نبعتها كملف بدل صورة */
    if (isImage) {
      try {
        return await state.sock.sendMessage(jid, { document: buffer, mimetype, fileName, caption: caption || undefined }, { mediaUploadTimeoutMs: 180000 });
      } catch (e) {
        errors.push('document:' + String((e && e.message) || e));
      }
    }
    throw new Error('media_failed | ' + errors.join(' | '));
  }

  async function sendText(phone, text) {
    if (!state.sock || state.status !== 'connected') throw new Error('whatsapp_not_connected');
    const jid = norm(phone) + '@s.whatsapp.net';
    return state.sock.sendMessage(jid, { text });
  }

  /* ريأكشن من رقم المجمع على رسالة (مثلاً ✅ على صورة اتسجلت) */
  async function sendReaction({ jid, msgId, emoji = '✅', fromMe = true }) {
    if (!state.sock || state.status !== 'connected') throw new Error('whatsapp_not_connected');
    if (!jid || !msgId) throw new Error('bad_args');
    await state.sock.sendMessage(jid, { react: { text: String(emoji), key: { remoteJid: String(jid), fromMe: Boolean(fromMe), id: String(msgId) } } });
    return { ok: true };
  }

  async function logout() {
    try { if (state.sock) await state.sock.logout(); } catch (e) { logger.warn({ err: e.message }, 'logout call failed'); }
    if (auth) await auth.clear();
    state.status = 'logged_out';
    state.me = '';
    state.qrDataUrl = '';
    stopped = true;
    try { if (state.sock) state.sock.end(undefined); } catch {}
    stopped = false;
    setTimeout(() => { connect().catch(() => {}); }, 500);
  }

  function snapshot() {
    return {
      slot,
      status: state.status,
      connected: state.status === 'connected',
      number: state.me,
      qr: state.qrDataUrl,
      qrAt: state.qrAt,
      pairCode: state.pairCode,
      pairAt: state.pairAt,
      pairPhone: PAIR_PHONE,
      pairError: state.pairError || '',
      pairing: pairingInfo(),
      error: state.lastError,
      lastCloseAt: state.lastCloseAt || 0,
      lastCloseCode: state.lastCloseCode || '',
      downForSec: state.status === 'connected' ? 0 : Math.round((Date.now() - (state.lastCloseAt || state.startedAt)) / 1000),
      uptimeSec: Math.round((Date.now() - state.startedAt) / 1000)
    };
  }


  let pairKeepUntil = 0;   /* لحد امتى نفضل نجدد الكود لوحده */

  async function requestNewPairingCode(opts) {
    const keepMs = opts && typeof opts.keepMs === 'number' ? opts.keepMs : 0;
    if (keepMs > 0) pairKeepUntil = Date.now() + keepMs;
    try { if (state.sock) state.sock.end(undefined); } catch {}
    state.status = 'starting';
    state.pairCode = '';
    state.pairError = '';
    reconnectAttempts = 0;
    wantPair = true;
    await connect();
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && wantPair && !state.pairCode) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    return snapshot();
  }

  const pauseAutoPair = (minutes) => { autoPausedUntil = Date.now() + Math.max(0, Number(minutes) || 0) * 60000; return { slot, pausedUntil: autoPausedUntil }; };

  return { slot, snapshot, sendText, sendMedia, sendReaction, checkNumber, logout, connect, requestNewPairingCode, listGroups, debugGroups, pauseAutoPair, tick: autoPairTick };
}

/* ===== مدير الجلسات: ٤ جلسات مستقلة على نفس الرقم =====
 * كل جلسة ليها اعتمادها وكود ربطها؛ أي رسالة بتتخصم مرة واحدة بالـID؛
 * الإنذار بيتبعت بس لما كل الجلسات تقع. */
export function createWa({ store, logger, onIncoming, onGroupIncoming, onAlert, onReaction }) {
  /* 1.19: ٣ جلسات افتراضيًا (السلوت التالت لجهاز إضافي) — الرابع بـWA_SLOTS صراحة */
  const SLOT_COUNT = Math.min(4, Math.max(1, Number(process.env.WA_SLOTS || 3)));
  const slots = [];
  for (let i = 1; i <= SLOT_COUNT; i++) {
    slots.push(createSlot({
      slot: i, store, logger, onIncoming, onGroupIncoming, onReaction,
      onAlert: (a) => {
        try {
          if (!slots.some((s) => s.snapshot().connected) && typeof onAlert === 'function') onAlert({ ...a, slot: i });
        } catch (e) {}
      }
    }));
  }

  slots.forEach((s) => { s.connect().catch((e) => logger.error({ err: e.message, slot: s.slot }, 'initial connect failed')); });
  const timer = setInterval(() => { slots.forEach((s) => { s.tick().catch(() => {}); }); }, 15000);
  if (timer.unref) timer.unref();

  const pick = (n) => slots[Math.min(slots.length, Math.max(1, Number(n) || 1)) - 1];
  const active = () => slots.find((s) => s.snapshot().connected) || slots[0];

  function snapshot() {
    const ss = slots.map((s) => s.snapshot());
    const any = ss.some((x) => x.connected);
    const p = ss.find((x) => x.connected) || ss[0] || {};
    return {
      status: any ? 'connected' : (p.status || 'disconnected'),
      connected: any,
      number: p.number || '',
      qr: p.qr || '', qrAt: p.qrAt || 0,
      pairCode: p.pairCode || '', pairAt: p.pairAt || 0,
      pairPhone: p.pairPhone || '', pairError: p.pairError || '',
      pairing: p.pairing,
      error: any ? '' : (p.error || ''),
      lastCloseAt: ss.reduce((m, x) => Math.max(m, x.lastCloseAt || 0), 0),
      lastCloseCode: p.lastCloseCode || '',
      downForSec: any ? 0 : (p.downForSec || 0),
      uptimeSec: p.uptimeSec || 0,
      slotsOnline: ss.filter((x) => x.connected).length,
      slotsTotal: ss.length,
      slots: ss.map((x) => ({ slot: x.slot, status: x.status, connected: x.connected, number: x.number, error: x.error, pairCode: x.pairCode, pairAt: x.pairAt, pairing: x.pairing, lastCloseCode: x.lastCloseCode, downForSec: x.downForSec }))
    };
  }

  return {
    snapshot,
    slots: () => slots.map((s) => s.snapshot()),
    slot: (n) => pick(n).snapshot(),
    sendText: (...a) => active().sendText(...a),
    sendMedia: (...a) => active().sendMedia(...a),
    sendReaction: (...a) => active().sendReaction(...a),
    checkNumber: (...a) => active().checkNumber(...a),
    listGroups: (...a) => active().listGroups(...a),
    debugGroups: (...a) => active().debugGroups(...a),
    connect: () => { slots.forEach((s) => s.connect().catch(() => {})); },
    logout: (n) => pick(n).logout(),
    requestNewPairingCode: (n) => pick(n).requestNewPairingCode({ keepMs: 20 * 60000 }),
    pauseAutoPair: (n, minutes) => pick(n).pauseAutoPair(minutes),
    /* مسح اعتماد جلسة بالكامل (creds + كل مفاتيحها) — slot1 محمي */
    resetSlot: async (n) => {
      const num = Number(n) || 1;
      if (num === 1) throw new Error('refuse_slot1');
      const s = pick(num);
      try { await s.logout(); } catch (e) {}
      try { await store.del('wa_auth_creds_' + num); } catch (e) {}
      let deleted = 0;
      try {
        const rows = await store.list('wa_auth_k' + num + '_', {}, { limit: 1000 });
        for (const r of rows) { try { await store.del(r.id); deleted += 1; } catch (e) {} }
      } catch (e) {}
      return { slot: num, deletedKeys: deleted };
    }
  };
}
