/**
 * Storage on the existing sl_records table (id text primary key, data jsonb).
 * Session blobs are sealed with AES-256-GCM (CREDS_KEY) because that table is
 * readable with the publishable key the public pages already carry.
 */
import { seal, open } from './crypto.js';

const TABLE = 'sl_records';

export function makeStore(supabase, logger) {
  async function get(id) {
    const { data, error } = await supabase.from(TABLE).select('data').eq('id', id).maybeSingle();
    if (error) { logger.error({ err: error.message, id }, 'read failed'); return null; }
    return data ? data.data : null;
  }
  async function put(id, data) {
    const { error } = await supabase.from(TABLE).upsert({ id, data }, { onConflict: 'id' });
    if (error) logger.error({ err: error.message, id }, 'write failed');
  }
  async function del(id) {
    const { error } = await supabase.from(TABLE).delete().eq('id', id);
    if (error) logger.error({ err: error.message, id }, 'delete failed');
  }
  async function list(prefix, filters = {}, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 500, 1), 1000);
    let q = supabase.from(TABLE).select('id,data').like('id', prefix + '%');
    for (const [k, v] of Object.entries(filters)) q = q.eq(`data->>${k}`, v);
    if (opts.order) q = q.order('id', { ascending: opts.order === 'asc' });
    if (opts.lt) q = q.lt('id', opts.lt);
    if (opts.gt) q = q.gt('id', opts.gt);
    const { data, error } = await q.limit(limit);
    if (error) { logger.error({ err: error.message, prefix }, 'list failed'); return []; }
    return data || [];
  }

  /* --- whatsapp session (sealed) --- */
  async function readSealed(id) {
    const row = await get(id);
    if (!row) return null;
    try { return open(row); } catch (e) { logger.error({ err: e.message, id }, 'unseal failed'); return null; }
  }
  const writeSealed = (id, obj) => put(id, seal(obj));

  return { get, put, del, list, readSealed, writeSealed };
}
