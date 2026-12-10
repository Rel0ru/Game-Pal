// Small persisted blobs in a Durable Object's SQLite (one row per key, gzip JSON). Used for state that is costly to
// rebuild after an eviction (catalogs, event metadata) and written once per sweep, so row-write cost stays tiny.
export function blobTable(sql) { sql.exec('CREATE TABLE IF NOT EXISTS blobs (k TEXT PRIMARY KEY, v BLOB, at INTEGER)'); }
export async function saveBlob(sql, k, obj) {
  const gz = await new Response(new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  sql.exec('INSERT INTO blobs (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at', k, gz, Math.floor(Date.now() / 1000));
  return gz.byteLength;
}
export async function loadBlob(sql, k) {
  const r = sql.exec('SELECT v, at FROM blobs WHERE k = ?', k).toArray()[0];
  if (!r) return null;
  const txt = await new Response(new Blob([r.v]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return { at: r.at, v: JSON.parse(txt) };
}
