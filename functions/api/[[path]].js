// Family Tree — tiny API for Cloudflare Pages Functions + D1.
// Needs: a D1 binding named DB. Optional (recommended): a secret named FAMILY_KEY.
// Every person, partnership and photo is one row, so relatives editing at the same time don't overwrite each other.

const KEY = /^(meta|[puf]-[\w.~:@+-]{1,120})$/;
const MAX_DOC = 600_000;      // ~600 KB per document (a photo is ~40 KB)
const PAGE = 400;             // rows per read

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS docs (k TEXT PRIMARY KEY, val TEXT, seq INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS docs_seq ON docs(seq)'),
    db.prepare('CREATE TABLE IF NOT EXISTS hist (k TEXT NOT NULL, val TEXT, at INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS hist_at ON hist(at)'),
  ]);
  ready = true;
}

function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function onRequest({ request, env, params }) {
  const db = env.DB;
  if (!db) return json({ error: 'The database isn’t connected yet: add a D1 binding named DB, then redeploy.' }, 500);
  if (env.FAMILY_KEY && !sameKey(request.headers.get('x-family-key') || '', env.FAMILY_KEY)) return json({ error: 'locked' }, 401);

  const path = [].concat(params.path || []).join('/');
  await init(db);

  if (path === 'ping') return json({ ok: true });
  if (path !== 'tree') return json({ error: 'not found' }, 404);

  if (request.method === 'GET') {
    const since = Math.max(0, parseInt(new URL(request.url).searchParams.get('since') || '0', 10) || 0);
    const { results } = await db.prepare('SELECT k, val, seq FROM docs WHERE seq > ? ORDER BY seq LIMIT ?').bind(since, PAGE).all();
    const seq = results.length ? results[results.length - 1].seq : since;
    return json({ docs: results.map(r => [r.k, r.val]), seq, more: results.length === PAGE });
  }

  if (request.method === 'POST') {
    if ((+request.headers.get('content-length') || 0) > 25_000_000) return json({ error: 'too large' }, 413);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
    const set = body && typeof body.set === 'object' && body.set ? body.set : {};
    const del = Array.isArray(body && body.del) ? body.del : [];
    const now = Date.now(), stmts = [];
    const keep = k => k[0] !== 'f'; // photos never change, so they need no history
    const upsert = 'INSERT INTO docs (k, val, seq) VALUES (?1, ?2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM docs)) ON CONFLICT(k) DO UPDATE SET val = excluded.val, seq = excluded.seq';

    for (const [k, v] of Object.entries(set)) {
      if (!KEY.test(k) || typeof v !== 'string' || v.length > MAX_DOC) return json({ error: 'invalid document ' + k }, 400);
      try { const o = JSON.parse(v); if (!o || typeof o !== 'object' || Array.isArray(o)) throw 0; } catch { return json({ error: 'invalid document ' + k }, 400); }
      if (keep(k)) stmts.push(db.prepare('INSERT INTO hist (k, val, at) SELECT k, val, ? FROM docs WHERE k = ? AND val IS NOT NULL').bind(now, k));
      stmts.push(db.prepare(upsert).bind(k, v));
    }
    for (const k of del) {
      if (typeof k !== 'string' || !KEY.test(k)) return json({ error: 'invalid key' }, 400);
      if (keep(k)) stmts.push(db.prepare('INSERT INTO hist (k, val, at) SELECT k, val, ? FROM docs WHERE k = ? AND val IS NOT NULL').bind(now, k));
      stmts.push(db.prepare(upsert).bind(k, null)); // tombstone, so other devices learn about the deletion
    }
    if (stmts.length > 200) return json({ error: 'too many changes at once' }, 400);
    if (Math.random() < 0.02) stmts.push(db.prepare('DELETE FROM hist WHERE at < ?').bind(now - 180 * 864e5)); // keep 6 months of history
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true });
  }

  return json({ error: 'method not allowed' }, 405);
}
