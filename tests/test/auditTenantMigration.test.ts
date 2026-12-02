/**
 * tenant_id on databases created before the column existed (card 26f0f873).
 *
 * The live data/audit.db and data/cean.db were created without tenant_id. CREATE TABLE IF NOT EXISTS leaves
 * an existing table as it is, so the tenant index and every audit insert failed ("table audit_log has no
 * column named tenant_id", ~240 log lines a day). These tests build such an old database on disk and run the
 * real modules on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureColumn } from '@packages/core-logic/sqliteColumns.js';

vi.mock('@packages/utils/logger.js', () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  setAgentStatus: vi.fn(),
}));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-tenant-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.AUDIT_LOG_DB;
  delete process.env.DATABASE_PATH;
});

/** audit_log exactly as the live audit.db has it (measured 2026-11-27): no tenant_id. */
function oldAuditDb(file: string, rows = 3) {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      agent_name TEXT NOT NULL,
      action TEXT NOT NULL,
      resource TEXT,
      result TEXT NOT NULL CHECK (result IN ('ALLOWED', 'DENIED')),
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_audit_agent ON audit_log(agent_name);
    CREATE INDEX idx_audit_result ON audit_log(result);
    CREATE INDEX idx_audit_timestamp ON audit_log(timestamp);
  `);
  const ins = db.prepare('INSERT INTO audit_log (timestamp, agent_name, action, resource, result, reason) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < rows; i++) ins.run(`2026-04-1${i}T00:00:00.000Z`, `Old${i}`, 'execute', `r${i}`, 'ALLOWED', null);
  db.close();
}

const columnsOf = (file: string, table: string) => {
  const db = new Database(file, { readonly: true });
  const cols = (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>).map((c) => c.name);
  const idx = (db.prepare(`SELECT name FROM pragma_index_list(?)`).all(table) as Array<{ name: string }>).map((c) => c.name);
  db.close();
  return { cols, idx };
};

describe('ensureColumn', () => {
  it('adds a missing column once, leaves an existing one, ignores a missing table, refuses odd identifiers', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); INSERT INTO t (a) VALUES (\'x\')');
    expect(ensureColumn(db, 't', 'b', "TEXT NOT NULL DEFAULT 'system'")).toBe(true);
    expect(ensureColumn(db, 't', 'b', "TEXT NOT NULL DEFAULT 'system'")).toBe(false);
    expect(db.prepare('SELECT b FROM t').get()).toEqual({ b: 'system' });
    expect(ensureColumn(db, 'nincs', 'b', 'TEXT')).toBe(false);
    expect(() => ensureColumn(db, 't; DROP TABLE t', 'b', 'TEXT')).toThrow(/invalid identifier/);
    expect(() => ensureColumn(db, 't', 'b c', 'TEXT')).toThrow(/invalid identifier/);
    db.close();
  });
});

describe('audit_log on an old database (packages/core-logic/auditLog.ts)', () => {
  it('adds tenant_id and its index, keeps the old rows as "system", and records new entries', async () => {
    const file = path.join(dir, 'audit.db');
    oldAuditDb(file, 3);
    process.env.AUDIT_LOG_DB = file;
    vi.resetModules();
    const audit = await import('@packages/core-logic/auditLog.js');
    try {
      await audit.record('ALLOWED', 'Developer', 'execute', 'write_file');
      await audit.record('DENIED', 'Researcher', 'execute', 'rm', 'no', 'tenant-a');
      const all = await audit.getAuditLog(50);
      expect(all.map((e) => e.agentName)).toEqual(['Researcher', 'Developer', 'Old2', 'Old1', 'Old0']);
      const system = await audit.getAuditLog(50, 0, 'system');
      expect(system.map((e) => e.agentName)).toEqual(['Developer', 'Old2', 'Old1', 'Old0']);
      const tenantA = await audit.getAuditLog(50, 0, 'tenant-a');
      expect(tenantA.map((e) => e.agentName)).toEqual(['Researcher']);
    } finally {
      await audit.closeAuditDb();
    }
    const { cols, idx } = columnsOf(file, 'audit_log');
    expect(cols).toContain('tenant_id');
    expect(idx).toContain('idx_audit_tenant');
  });

  it('opening the migrated database again changes nothing and still records', async () => {
    const file = path.join(dir, 'audit.db');
    oldAuditDb(file, 1);
    process.env.AUDIT_LOG_DB = file;
    for (let round = 0; round < 2; round++) {
      vi.resetModules();
      const audit = await import('@packages/core-logic/auditLog.js');
      await audit.record('ALLOWED', `Round${round}`, 'execute', 'x');
      await audit.closeAuditDb();
    }
    const db = new Database(file, { readonly: true });
    expect(db.prepare('SELECT agent_name, tenant_id FROM audit_log ORDER BY id').all()).toEqual([
      { agent_name: 'Old0', tenant_id: 'system' },
      { agent_name: 'Round0', tenant_id: 'system' },
      { agent_name: 'Round1', tenant_id: 'system' },
    ]);
    db.close();
  });
});

describe('cean_chat_history on an old database (apps/mcp-core/server/routes/cean.ts)', () => {
  it('adds tenant_id and the tenant index at startup', async () => {
    const file = path.join(dir, 'cean.db');
    const old = new Database(file);
    old.exec(`
      CREATE TABLE cean_chat_history (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
        task_id TEXT, timestamp INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO cean_chat_history VALUES ('m1', 's1', 'user', 'szia', NULL, 1, '2026-04-08T03:02:26.400Z');
    `);
    old.close();
    process.env.DATABASE_PATH = file;
    vi.resetModules();
    const logger = await import('@packages/utils/logger.js');
    await import('../../apps/mcp-core/server/routes/cean.js');
    expect(vi.mocked(logger.logError).mock.calls.filter((c) => String(c[1]).includes('Table init failed'))).toEqual([]);
    const { cols, idx } = columnsOf(file, 'cean_chat_history');
    expect(cols).toContain('tenant_id');
    expect(idx).toContain('idx_tenant_id');
    const db = new Database(file, { readonly: true });
    expect(db.prepare('SELECT id, tenant_id FROM cean_chat_history').all()).toEqual([{ id: 'm1', tenant_id: 'system' }]);
    db.close();
  });
});
