/**
 * Adds a column to an existing SQLite table when it is missing.
 *
 * `CREATE TABLE IF NOT EXISTS` never changes a table that already exists, so a table created before a
 * column was added to its schema keeps its old shape, and every statement that names the new column fails
 * ("table audit_log has no column named tenant_id"). Call this after the CREATE TABLE and BEFORE any
 * index or statement that uses the column.
 *
 * Returns true when the column was added, false when it was already there or the table does not exist.
 */
export interface ColumnDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  exec(sql: string): unknown;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function ensureColumn(db: ColumnDb, table: string, column: string, definition: string): boolean {
  if (!IDENTIFIER.test(table) || !IDENTIFIER.test(column)) {
    throw new Error(`ensureColumn: invalid identifier ${table}.${column}`);
  }
  const columns = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>;
  if (columns.length === 0) return false;
  if (columns.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}
