import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, Browsers, makeCacheableSignalKeyStore } from 'baileys';
import pino from 'pino';
const logger = pino({ level: 'error' });
const { state, saveCreds } = await useMultiFileAuthState('/tmp/wa-test-auth');
const { version } = await fetchLatestBaileysVersion();
const sock = makeWASocket({
  version, auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
  logger, printQRInTerminal: false, browser: Browsers.ubuntu('Chrome'),
  markOnline: false, syncFullHistory: false
});
sock.ev.on('creds.update', saveCreds);
sock.ev.on('connection.update', (u) => { if (u.connection) console.log('CONN', u.connection, u.lastDisconnect?.error?.message || ''); });
await new Promise(r => setTimeout(r, 6000));
try {
  const code = await sock.requestPairingCode('201023027966');
  console.log('CODE', code);
} catch (e) {
  console.log('ERR', e?.message, '| status', e?.output?.statusCode, '| data', JSON.stringify(e?.data || {}).slice(0,300));
}
process.exit(0);
