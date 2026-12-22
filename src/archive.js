// One-time move of the retired Market Lab ledger out of SQLite: every old table is written to R2 as gzip JSON
// (archive/market-lab/...), read back and counted, and only then dropped. Runs in small steps while no game is near.
const TABLES = ['emissions', 'twins', 'strategies', 'orders', 'positions', 'audit', 'ai_checks'], CHUNK = 8000, STEPS = 6;
export async function archiveOld(sql, lake, save, prog) {
  if (!lake || prog?.done) return; const st = prog || { table: 0, after: 0, part: 0, rows: 0 };
  for (let i = 0; i < STEPS && st.table < TABLES.length; i++) {
    const T = TABLES[st.table]; if (!sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, T).toArray().length) { Object.assign(st, { table: st.table + 1, after: 0, part: 0, rows: 0 }); save(st); continue; }
    const rows = sql.exec(`SELECT rowid AS _r, * FROM ${T} WHERE rowid > ? ORDER BY rowid LIMIT ${CHUNK}`, st.after).toArray();
    if (rows.length) {
      const key = `archive/market-lab/${T}/${String(st.part).padStart(4, '0')}.json.gz`, gz = await new Response(new Blob([JSON.stringify(rows)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
      await lake.put(key, gz); const h = await lake.head(key); if (h?.size !== gz.byteLength) throw new Error(`${key} did not store completely`);
      Object.assign(st, { after: rows[rows.length - 1]._r, part: st.part + 1, rows: st.rows + rows.length }); save(st); continue;
    }
    const n = sql.exec(`SELECT count(*) AS n FROM ${T}`).toArray()[0].n; if (n !== st.rows) throw new Error(`${T}: archived ${st.rows} of ${n} rows; not dropping`);
    sql.exec(`DROP TABLE ${T}`); st.log = [...(st.log || []), `${T}: ${n} rows`]; Object.assign(st, { table: st.table + 1, after: 0, part: 0, rows: 0 }); save(st);
  }
  if (st.table >= TABLES.length) { sql.exec(`DELETE FROM blobs WHERE k IN ('view')`); save({ done: true, log: st.log }); }
}
