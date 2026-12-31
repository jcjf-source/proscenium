import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(dataDir: string) {
  mkdirSync(join(dataDir, 'attachments'), { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'proscenium.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, imported_at INTEGER NOT NULL, started_at INTEGER NOT NULL, duration_ms REAL NOT NULL,
      source TEXT NOT NULL, files TEXT NOT NULL, branch TEXT, commit_sha TEXT, pw_version TEXT, is_sample INTEGER NOT NULL DEFAULT 0,
      warnings TEXT NOT NULL, global_errors TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tests (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, key TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER NOT NULL, title TEXT NOT NULL, path TEXT NOT NULL, project TEXT NOT NULL,
      outcome TEXT NOT NULL, duration_ms REAL NOT NULL, attempts INTEGER NOT NULL,
      fingerprint TEXT, headline TEXT, kind TEXT, message TEXT
    );
    CREATE INDEX IF NOT EXISTS tests_run ON tests(run_id);
    CREATE INDEX IF NOT EXISTS tests_key ON tests(key);
    CREATE INDEX IF NOT EXISTS tests_fingerprint ON tests(fingerprint);
    CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY, test_id INTEGER NOT NULL REFERENCES tests(id) ON DELETE CASCADE, retry INTEGER NOT NULL,
      status TEXT NOT NULL, duration_ms REAL NOT NULL, started_at INTEGER NOT NULL, errors TEXT NOT NULL, stdout TEXT NOT NULL, stderr TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attempts_test ON attempts(test_id);
    CREATE TABLE IF NOT EXISTS attachments (
      id INTEGER PRIMARY KEY, attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
      name TEXT NOT NULL, content_type TEXT NOT NULL, sha TEXT, size INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attachments_attempt ON attachments(attempt_id);
    CREATE INDEX IF NOT EXISTS attachments_sha ON attachments(sha);
    CREATE TABLE IF NOT EXISTS ado_links (url TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ado_seen (link TEXT PRIMARY KEY, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pipeline_names (link TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS run_links (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, link TEXT NOT NULL, PRIMARY KEY (run_id, link));
    CREATE INDEX IF NOT EXISTS run_links_link ON run_links(link);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS api_docs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT, hosts TEXT NOT NULL, pages INTEGER NOT NULL, added_at INTEGER NOT NULL, warnings TEXT NOT NULL, operations TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cron_dashboards (id TEXT PRIMARY KEY, name TEXT NOT NULL, sources TEXT NOT NULL, created_at INTEGER NOT NULL);
  `);
  // Columns added since the first version.
  const columns = new Set(db.prepare('PRAGMA table_info(runs)').all().map(c => c.name));
  for (const name of ['external_id', 'source_url', 'pipeline']) if (!columns.has(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} TEXT`);
  if (!db.prepare('PRAGMA table_info(cron_dashboards)').all().some(c => c.name === 'tags')) db.exec('ALTER TABLE cron_dashboards ADD COLUMN tags TEXT');
  if (!columns.has('rerun_of')) db.exec('ALTER TABLE runs ADD COLUMN rerun_of INTEGER');
  return db;
}
export type Db = DatabaseSync;
