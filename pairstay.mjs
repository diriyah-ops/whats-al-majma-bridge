import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, Browsers, makeCacheableSignalKeyStore } from 'baileys';
import pino from 'pino';
import fs from 'fs';
const logger = pino({ level: 'error' });
const AUTH = process.env.AUTH_DIR || '/tmp/wa-pair-auth';
const { state, saveCreds } = await useMultiFileAuthState(AUTH);
const { version } = await fetchLatestBaileysVersion();
const sock = makeWASocket({
  version, auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
  logger, printQRInTerminal: false, browser: Browsers.ubuntu('Chrome'),
  markOnline: false, syncFullHistory: false
});
sock.ev.on('creds.update', saveCreds);
sock.ev.on('connection.update', (u) => {
  if (u.connection) console.log('CONN', u.connection, (u.lastDisconnect?.error?.message) || '');
  if (u.connection === 'open') console.log('OPENED', sock.user?.id || '');
});
sock.ev.on('messages.upsert', ({ messages, type }) => {
  if (type !== 'notify') return;
  for (const m of messages || []) {
    const t = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
    console.log('MSG', (m.key.remoteJid||''), m.key.fromMe ? 'me' : 'them', t.slice(0,120));
  }
});
await new Promise(r => setTimeout(r, 6000));
if (!state.creds.registered) {
  try {
    const code = await sock.requestPairingCode(process.env.WA_PHONE || '201023027966');
    console.log('CODE', code);
  } catch (e) {
    console.log('ERR', e?.message, e?.output?.statusCode);
  }
} else {
  console.log('ALREADY_REGISTERED');
}
setInterval(() => {}, 60000);
