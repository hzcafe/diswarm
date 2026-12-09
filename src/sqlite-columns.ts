import type { Database } from 'bun:sqlite';

export function hasTable(db: Database, name: string) {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

type Storage = 'TEXT' | 'INTEGER' | 'REAL';
type Column = Storage | `${Storage} NOT NULL DEFAULT ${string}`;

// An immediate transaction keeps two openers from applying the same schema change.
export function addColumns(db: Database, table: string, columns: Record<string, Column>): string[] {
  return db.transaction(() => {
    const rows = db.query<{ name: string }, [string]>('SELECT name FROM pragma_table_info(?)').all(table);
    const present = new Set(rows.map(row => row.name));
    const missing = Object.keys(columns).filter(column => !present.has(column));
    for (const column of missing) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${columns[column]}`);
    return missing;
  }).immediate();
}
