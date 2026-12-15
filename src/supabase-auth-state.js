/**
 * Baileys auth state stored in Supabase (table wa_auth).
 * The session survives restarts, so the phone never has to scan a new QR
 * unless WhatsApp itself invalidates the linked device.
 */
import { initAuthCreds } from 'baileys';

const CREDS_ID = 'creds';
const KEY_PREFIX = 'key:';

export async function useSupabaseAuthState(supabase, logger) {
  async function read(id) {
    const { data, error } = await supabase.from('wa_auth').select('value').eq('id', id).maybeSingle();
    if (error) { logger.error({ err: error.message, id }, 'wa_auth read failed'); return null; }
    return data ? data.value : null;
  }
  async function write(id, value) {
    const { error } = await supabase.from('wa_auth').upsert({ id, value, updated_at: new Date().toISOString() }, { onConflict: 'id' });
    if (error) logger.error({ err: error.message, id }, 'wa_auth write failed');
  }
  async function remove(id) {
    const { error } = await supabase.from('wa_auth').delete().eq('id', id);
    if (error) logger.error({ err: error.message, id }, 'wa_auth delete failed');
  }

  const storedCreds = await read(CREDS_ID);
  const creds = storedCreds || initAuthCreds();

  const keys = {
    async get(type, ids) {
      const out = {};
      if (!ids || !ids.length) return out;
      const rows = ids.map((id) => KEY_PREFIX + type + ':' + id);
      const { data, error } = await supabase.from('wa_auth').select('id,value').in('id', rows);
      if (error) { logger.error({ err: error.message }, 'wa_auth keys read failed'); return out; }
      for (const row of data || []) {
        const id = row.id.slice((KEY_PREFIX + type + ':').length);
        out[id] = row.value;
      }
      return out;
    },
    async set(data) {
      const puts = [];
      const dels = [];
      for (const [key, value] of Object.entries(data)) {
        const id = KEY_PREFIX + key;
        if (value === null || value === undefined) dels.push(id);
        else puts.push({ id, value, updated_at: new Date().toISOString() });
      }
      if (puts.length) {
        const { error } = await supabase.from('wa_auth').upsert(puts, { onConflict: 'id' });
        if (error) logger.error({ err: error.message }, 'wa_auth keys write failed');
      }
      if (dels.length) {
        const { error } = await supabase.from('wa_auth').delete().in('id', dels);
        if (error) logger.error({ err: error.message }, 'wa_auth keys delete failed');
      }
    }
  };

  return {
    state: { creds, keys },
    saveCreds: () => write(CREDS_ID, creds),
    clear: async () => {
      const { error } = await supabase.from('wa_auth').delete().neq('id', '');
      if (error) logger.error({ err: error.message }, 'wa_auth clear failed');
    }
  };
}
