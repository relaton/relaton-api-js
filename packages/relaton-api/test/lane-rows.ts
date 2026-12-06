export interface LaneRow {
  key: string;
  flavor: string;
  year: number | null;
  norm: string;
  undated: string;
  allParts: string;
}

export async function insertLaneRow(db: D1Database, row: LaneRow): Promise<void> {
  const file = `data/${row.key.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.yaml`;
  const data = JSON.stringify({ docidentifier: [{ content: row.key, type: row.flavor.toUpperCase(), primary: true }] });
  await db.batch([
    db.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?, ?, ?, ?, ?)")
      .bind(row.key, row.flavor, file, data, "2026-12-02T00:00:00Z"),
    db.prepare(
      `INSERT INTO documents_search (key, flavor, file, docid, title, year, norm, undated_norm, allparts_norm)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(row.key, row.flavor, file, row.key, row.key, row.year, row.norm, row.undated, row.allParts),
  ]);
}

export async function deleteLaneRow(db: D1Database, key: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM documents_search WHERE key = ?").bind(key),
    db.prepare("DELETE FROM documents_v2 WHERE key = ?").bind(key),
  ]);
}
