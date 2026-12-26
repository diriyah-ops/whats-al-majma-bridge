/**
 * Baileys auth state kept in sl_records (sealed with AES-256-GCM).
 * Survives restarts, so the phone never scans/pairs again unless WhatsApp
 * invalidates the linked device.
 */
import { initAuthCreds } from 'baileys';

/* slot 1 keeps the original ids so the live session is never disturbed */
export async function useStoreAuthState(store, logger, slot = 1) {
  const n = Number(slot) || 1;
  const CREDS_ID = n === 1 ? 'wa_auth_creds' : `wa_auth_creds_${n}`;
  const keyId = (type, id) => (n === 1 ? `wa_auth_k_${type}_${id}` : `wa_auth_k${n}_${type}_${id}`);

  const storedCreds = await store.readSealed(CREDS_ID);
  const creds = storedCreds || initAuthCreds();

  const keys = {
    async get(type, ids) {
      const out = {};
      await Promise.all((ids || []).map(async (id) => {
        const v = await store.readSealed(keyId(type, id));
        if (v) out[id] = v;
      }));
      return out;
    },
    async set(data) {
      await Promise.all(Object.entries(data).map(async ([key, value]) => {
        const [type, ...rest] = key.split('-');
        const id = keyId(type, rest.join('-'));
        if (value === null || value === undefined) await store.del(id);
        else await store.writeSealed(id, value);
      }));
    }
  };

  return {
    state: { creds, keys },
    saveCreds: () => store.writeSealed(CREDS_ID, creds),
    clear: async () => { await store.del(CREDS_ID); }
  };
}
