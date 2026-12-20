import initSqlJs from 'sql.js';
import type { Database, SqlJsStatic, QueryExecResult } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { randomBytes } from 'crypto';
import type { NetSource, NetArticle, NetReadState, NetInterest } from '../types';

const DB_PATH = path.join(__dirname, '..', '..', 'data', 'net.db');
const DEFAULT_USER = 'default';

// --- Users ---

export function getUserByToken(token: string): { id: string; username: string; display_name: string } | null {
  return execOne(
    'SELECT id, username, display_name FROM net_users WHERE token = ?',
    [token]
  ) as { id: string; username: string; display_name: string } | null;
}

export function getUserById(userId: string): { id: string; username: string; display_name: string } | null {
  return execOne(
    'SELECT id, username, display_name FROM net_users WHERE id = ?',
    [userId]
  ) as { id: string; username: string; display_name: string } | null;
}

export function createUser(username: string, displayName: string | null): { id: string; username: string; display_name: string; token: string } {
  const id = generateId();
  const token = generateToken();
  run(
    `INSERT INTO net_users (id, username, display_name, token) VALUES (?, ?, ?, ?)`,
    [id, username, displayName || username, token]
  );
  return { id, username, display_name: displayName || username, token };
}

export function listUsers(): { id: string; username: string; display_name: string; token: string | null; created_at: string }[] {
  return execAndReturn(
    `SELECT id, username, display_name, token, created_at FROM net_users ORDER BY created_at ASC`
  );
}

export function deleteUser(userId: string): boolean {
  const user = getUserById(userId);
  if (!user) return false;
  // Clean up their read state too
  run(`DELETE FROM net_read_state WHERE user_id = ?`, [userId]);
  run(`DELETE FROM net_users WHERE id = ?`, [userId]);
  return true;
}

export function getUserByUsername(username: string): { id: string; username: string } | null {
  return execOne(`SELECT id, username FROM net_users WHERE username = ?`, [username]);
}

function generateToken(): string {
  // 32 hex chars of crypto randomness — URL-safe, no ambiguity
  return randomBytes(16).toString('hex');
}


let SQL: SqlJsStatic | null = null;
let db: Database | null = null;
let dbMtime = 0;

export async function initDb(): Promise<void> {
  if (db) return;
  SQL = await initSqlJs();

  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let recoveryMode = false;
  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    try {
      db = new SQL.Database(buffer);
      // Verify the DB is functional before committing to it
      db.exec('SELECT 1');
      lastGoodSnapshot = buffer;
    } catch (err: any) {
      console.error(`[net] Database corrupted, creating fresh: ${DB_PATH}`, err.message);
      // Backup the corrupt file for forensic analysis
      const backupPath = DB_PATH + `.corrupt.${Date.now()}`;
      fs.copyFileSync(DB_PATH, backupPath);
      console.log(`[net] Corrupt DB backed up to ${backupPath}`);
      db = new SQL.Database();
      recoveryMode = true;
    }
  } else {
    db = new SQL.Database();
  }

  dbMtime = Date.now();
  db.run('PRAGMA foreign_keys = ON');
  initSchema();
  runMigrations();
  if (recoveryMode) saveDb();
}

function reloadIfStale(): void {
  if (!SQL || !fs.existsSync(DB_PATH)) return;
  const fileMtime = fs.statSync(DB_PATH).mtimeMs;
  if (fileMtime > dbMtime) {
    const buffer = fs.readFileSync(DB_PATH);
    try {
      const newDb = new SQL.Database(buffer);
      newDb.exec('SELECT 1'); // Verify before replacing in-memory DB
      newDb.run('PRAGMA foreign_keys = ON');
      db = newDb;
      dbMtime = fileMtime;
      lastGoodSnapshot = buffer;
    } catch (err: any) {
      console.error(`[net] Reload failed, keeping in-memory DB. Corrupt file reverted.`, err.message);
      // Don't replace the working in-memory DB with a corrupt file
    }
  }
}

function getDb(): Database {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  reloadIfStale();
  return db;
}

// --- Handle recovery ---
//
// sql.js's export() is not exception-safe. It CLOSES the database, reads the
// file out of the Emscripten filesystem, then reopens it — so if the middle
// step throws, the handle is left closed and every later query answers
// SQLITE_MISUSE ("bad parameter or other API misuse") for the life of the
// process. Measured live 2026-12-19: a fetch threw "memory access out of
// bounds", every request from then on returned 500, and the site stayed dead
// for 11 hours until the container was restarted. Nothing in the app could
// tell, because "the handle is closed" and "the query is wrong" look the same
// from the outside.
//
// So: treat those messages as "the handle is gone" rather than as a failed
// statement. Rebuild the handle from the last copy known to be good and carry
// on; if no copy works, exit — the container restarts and reloads from disk,
// which is a recovery the process cannot do for itself.
const FATAL_HANDLE_ERRORS = [
  'memory access out of bounds',
  'bad parameter or other API misuse',
  'unable to close due to unfinalized statements',
];

// Thrown when the handle was lost during a SAVE rather than during the write:
// the statement itself succeeded, so the caller has to re-apply it to the
// recovered database (the recovered copy predates it).
class HandleLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandleLostError';
  }
}

function isFatalHandleError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return FATAL_HANDLE_ERRORS.some(m => msg.includes(m));
}

// The bytes of the most recent successful export. In memory rather than on
// disk because the file may hold a LATER state than the handle being rebuilt.
let lastGoodSnapshot: Uint8Array | null = null;

function recoverDatabase(reason: string): void {
  console.error(`[net] Database handle is unusable (${reason}) — rebuilding from the last good copy`);
  const candidates: Uint8Array[] = [];
  if (lastGoodSnapshot) candidates.push(lastGoodSnapshot);
  try {
    candidates.push(new Uint8Array(fs.readFileSync(DB_PATH)));
  } catch {
    // Nothing on disk to fall back on; the snapshot is all there is.
  }

  for (const bytes of candidates) {
    if (!SQL) break;
    try {
      const fresh = new SQL.Database(bytes);
      fresh.exec('SELECT 1');
      fresh.run('PRAGMA foreign_keys = ON');
      db = fresh;
      console.error('[net] Database recovered. Writes made since the last save were lost; serving again.');
      return;
    } catch (err: any) {
      console.error(`[net] Recovery copy rejected: ${err.message}`);
    }
  }

  console.error('[net] No usable database — exiting so the container restarts');
  process.exit(1);
}

function saveDb(): void {
  if (!db) return;
  let data: Uint8Array;
  try {
    data = db.export();
  } catch (err: any) {
    recoverDatabase(`export: ${err.message}`);
    throw new HandleLostError(err.message);
  }
  const buffer = Buffer.from(data);
  // A copy, not the Uint8Array sql.js handed back: that one may be a view into
  // the Emscripten heap, which later growth invalidates.
  lastGoodSnapshot = buffer;
  // Write beside the file and rename, so a failure mid-write cannot leave a
  // half-written database as the only thing on disk to recover from.
  const tmpPath = DB_PATH + '.tmp';
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, DB_PATH);
  dbMtime = fs.statSync(DB_PATH).mtimeMs;
  // sql.js closes and reopens the database inside export(), and the reopen
  // comes back with default PRAGMAs: foreign_keys reads 0 again afterwards.
  // Measured 2026-12-16 — it means ON DELETE CASCADE never fired in the live
  // app, so put the setting back on every save rather than trusting init.
  db.run('PRAGMA foreign_keys = ON');
}


// --- Write batching ---
// sql.js keeps the whole database in memory, so every run() would otherwise
// export and rewrite the entire file (tens of MB) — the fetch loop did that on
// every single INSERT, i.e. hundreds of full-file writes per cycle. Inside a
// batch the file is written once, at the end.
let saveBatchDepth = 0;

export function beginSaveBatch(): void {
  saveBatchDepth++;
}

export function endSaveBatch(): void {
  if (saveBatchDepth > 0) saveBatchDepth--;
  if (saveBatchDepth === 0) saveDb();
}

function initSchema(): void {
  const schemaPath = path.join(__dirname, '..', '..', 'sql', 'schema.sql');
  if (fs.existsSync(schemaPath)) {
    const schema = fs.readFileSync(schemaPath, 'utf-8');
    getDb().run(schema);
    saveDb();
  }
}

function runMigrations(): void {
  const d = getDb();
  let migrated = false;

  // Migration 1: Add user_id column to net_read_state if not present
  // (and drop the old single-column primary key to allow composite PK)
  try {
    d.run('SELECT user_id FROM net_read_state LIMIT 1');
  } catch {
    // Column doesn't exist — migrate
    d.run('DROP TABLE IF EXISTS net_read_state_old');
    d.run('ALTER TABLE net_read_state RENAME TO net_read_state_old');
    d.run(`
      CREATE TABLE net_read_state (
        user_id TEXT NOT NULL DEFAULT 'default',
        article_id TEXT NOT NULL REFERENCES net_articles(id) ON DELETE CASCADE,
        state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read', 'saved')),
        read_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, article_id)
      )
    `);
    // Copy existing rows, defaulting user_id
    const oldState = d.exec('SELECT article_id, state, read_at, created_at, updated_at FROM net_read_state_old');
    if (oldState.length > 0 && oldState[0].values) {
      for (const row of oldState[0].values) {
        const [article_id, state, read_at, created_at, updated_at] = row;
        d.run(
          `INSERT OR REPLACE INTO net_read_state (user_id, article_id, state, read_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          ['default', article_id, state, read_at, created_at, updated_at]
        );
      }
    }
    d.run('DROP TABLE IF EXISTS net_read_state_old');
    migrated = true;
  }

  // Migration 2: Ensure default user exists
  const userCheck = d.exec("SELECT 1 FROM net_users WHERE id = 'default'");
  if (userCheck.length === 0 || !userCheck[0].values || userCheck[0].values.length === 0) {
    try {
      d.run("INSERT OR IGNORE INTO net_users (id, username, display_name) VALUES ('default', 'scott', 'Scott')");
      migrated = true;
    } catch {
      // net_users table might not exist yet — schema.sql handles creation
    }
  }

  // Migration 3: Add token column to net_users
  try {
    d.run('SELECT token FROM net_users LIMIT 1');
  } catch {
    d.run('ALTER TABLE net_users ADD COLUMN token TEXT');
    d.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_net_users_token ON net_users(token)');
    d.run("UPDATE net_users SET token = 'scott-net-7x9k2m' WHERE id = 'default'");
    migrated = true;
  }

  // Migration 4: arXiv's export.arxiv.org RSS host stopped answering (the
  // feed URL was timing out on every cycle); the same feeds live at
  // rss.arxiv.org over https.
  let arxivUpdated = 0;
  const arxivRows = d.exec(
    "SELECT id, config FROM net_sources WHERE source_type = 'rss' AND config LIKE '%export.arxiv.org%'"
  );
  if (arxivRows.length > 0 && arxivRows[0].values) {
    for (const row of arxivRows[0].values) {
      const id = String(row[0]);
      let config: Record<string, unknown>;
      try {
        config = JSON.parse(String(row[1]));
      } catch {
        continue;
      }
      const url = typeof config.url === 'string' ? config.url : '';
      if (!url.includes('export.arxiv.org')) continue;
      config.url = url.replace('http://export.arxiv.org/', 'https://rss.arxiv.org/').replace('https://export.arxiv.org/', 'https://rss.arxiv.org/');
      d.run('UPDATE net_sources SET config = ? WHERE id = ?', [JSON.stringify(config), id]);
      arxivUpdated++;
    }
    if (arxivUpdated > 0) migrated = true;
  }

  // Migration 5: article lead images
  try {
    d.run('SELECT image_url FROM net_articles LIMIT 1');
  } catch {
    d.run('ALTER TABLE net_articles ADD COLUMN image_url TEXT');
    migrated = true;
  }

  // Migration 6: saved becomes independent of read state.
  // Reading and saving were one exclusive `state` column ('unread' | 'read' |
  // 'saved'), so marking a saved article read overwrote the save: the article
  // left the saved view and nothing recorded that it had ever been in it.
  // A saved row was never read (read_at NULL), so it migrates to state
  // 'unread' with saved = 1.
  try {
    d.run('SELECT saved FROM net_read_state LIMIT 1');
  } catch {
    try {
      d.run('BEGIN');
      d.run('ALTER TABLE net_read_state RENAME TO net_read_state_v1');
      d.run(`
        CREATE TABLE net_read_state (
          user_id TEXT NOT NULL REFERENCES net_users(id) ON DELETE CASCADE DEFAULT 'default',
          article_id TEXT NOT NULL REFERENCES net_articles(id) ON DELETE CASCADE,
          state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read')),
          saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
          read_at TIMESTAMP,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (user_id, article_id)
        )
      `);
      // Only rows whose article still exists: foreign keys were not actually
      // enforced until the PRAGMA was reapplied after each export (2026-12-16),
      // so this table can hold rows for articles since deleted (one on the live
      // database). They join to nothing and the new table would refuse them.
      d.run(`
        INSERT INTO net_read_state (user_id, article_id, state, saved, read_at, created_at, updated_at)
        SELECT rs.user_id, rs.article_id,
               CASE WHEN rs.state = 'saved' THEN 'unread' ELSE rs.state END,
               CASE WHEN rs.state = 'saved' THEN 1 ELSE 0 END,
               rs.read_at, rs.created_at, rs.updated_at
          FROM net_read_state_v1 rs
         WHERE EXISTS (SELECT 1 FROM net_articles a WHERE a.id = rs.article_id)
           AND EXISTS (SELECT 1 FROM net_users u WHERE u.id = rs.user_id)
      `);
      d.run('DROP TABLE net_read_state_v1');
      // Dropped with the old table, and INDEX names are global
      d.run('CREATE INDEX IF NOT EXISTS idx_net_read_state_article ON net_read_state(article_id)');
      d.run('COMMIT');
      migrated = true;
    } catch (err) {
      try { d.run('ROLLBACK'); } catch { /* no transaction left to roll back */ }
      throw err;
    }
  }

  if (migrated) saveDb();
}

// Helper: convert exec result columns+values arrays into objects
function rowsToObjects<T>(result: QueryExecResult | null): T[] {
  if (!result || !result.columns.length) return [];
  const { columns, values } = result;
  return values.map((row: any[]) => {
    const obj: any = {};
    columns.forEach((col: string, i: number) => {
      obj[col] = row[i];
    });
    return obj as T;
  });
}

function interpolate(sql: string, params?: any[]): string {
  if (!params || params.length === 0) return sql;
  let idx = 0;
  return sql.replace(/\?/g, () => {
    const val = params[idx++];
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number') return String(val);
    return `'${String(val).replace(/'/g, "''")}'`;
  });
}

function execAndReturn<T>(sql: string, params?: any[]): T[] {
  const query = interpolate(sql, params);
  const exec = (): T[] => {
    const results = getDb().exec(query);
    return results.length > 0 ? rowsToObjects<T>(results[0]) as T[] : [];
  };
  try {
    return exec();
  } catch (err) {
    if (!isFatalHandleError(err)) throw err;
    recoverDatabase(`query: ${(err as Error).message}`);
    return exec();
  }
}

function execOne<T>(sql: string, params?: any[]): T | null {
  const rows = execAndReturn<T>(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function run(sql: string, params?: any[]): void {
  const query = interpolate(sql, params);
  const apply = (): void => {
    getDb().run(query);
    if (saveBatchDepth === 0) saveDb();
  };
  try {
    apply();
  } catch (err) {
    // Two ways the handle can go under this statement: it failed itself, or it
    // landed and the save that followed lost the handle. Either way the
    // recovered database predates this write, so re-applying it is not a
    // duplicate — and it is the difference between a 500 and the write.
    if (!(err instanceof HandleLostError) && !isFatalHandleError(err)) throw err;
    if (!(err instanceof HandleLostError)) {
      recoverDatabase(`write: ${(err as Error).message}`);
    }
    apply();
  }
}

// --- Sources ---

export function getEnabledSources(): NetSource[] {
  const raw = execAndReturn<NetSource>(
    'SELECT * FROM net_sources WHERE enabled = 1 ORDER BY source_type, label'
  );
  return raw.map(s => ({
    ...s,
    config: typeof s.config === 'string' ? JSON.parse(s.config) : s.config,
  }));
}

export function updateSourceLastFetched(sourceId: string): void {
  run(
    "UPDATE net_sources SET last_fetched_at = datetime('now'), error_count = 0 WHERE id = ?",
    [sourceId]
  );
}

export function incrementSourceErrorCount(sourceId: string): void {
  run(
    'UPDATE net_sources SET error_count = error_count + 1 WHERE id = ?',
    [sourceId]
  );
}

// --- Articles ---

// "Seen" means stored now OR stored once and purged since: a purged article
// keeps a tombstone, so a feed still serving it cannot re-add it as new.
export function articleExistsByHash(contentHash: string): boolean {
  const row = execOne(
    `SELECT 1 as found FROM net_articles WHERE content_hash = ?
     UNION ALL
     SELECT 1 FROM net_article_tombstones WHERE content_hash = ?
     LIMIT 1`,
    [contentHash, contentHash]
  );
  return !!row;
}

export function articleExistsByFingerprint(fingerprint: string): boolean {
  const row = execOne('SELECT 1 as found FROM net_articles WHERE fingerprint = ? LIMIT 1', [fingerprint]);
  return !!row;
}

// --- Retention ---

/**
 * The working set is bounded by age, with two exceptions.
 *
 * Kept: anything saved; anything fetched within RETENTION_DAYS; and each
 * source's own newest KEEP_PER_SOURCE articles however old they are, because a
 * quiet source's newest post can be months old and it is still that source's
 * current output (Lilian Weng's newest article was 175 days old; The Gradient's
 * 300). Without that clause a 30-day rule empties every slow feed.
 *
 * Gone: everything else, with its content_hash left in net_article_tombstones
 * so the fetcher's dedup still sees it. Tombstones are the URL hash only (a
 * fingerprint here cost as much as the articles) and expire after
 * TOMBSTONE_DAYS: by then nothing that was purged is still in a feed window.
 */
export const KEEP_PER_SOURCE = 100;
export const TOMBSTONE_DAYS = 180;

export interface PurgeResult {
  purged: number;
  retention_days: number;
}

export function purgeOldArticles(
  retentionDays: number,
  keepPerSource: number = KEEP_PER_SOURCE
): PurgeResult {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { purged: 0, retention_days: retentionDays };
  }
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  const cte = `
    WITH ranked AS (
      SELECT a.id,
             ROW_NUMBER() OVER (
               PARTITION BY a.source_id
               ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.id
             ) AS rn
      FROM net_articles a
    ),
    doomed AS (
      SELECT a.id, a.content_hash
      FROM net_articles a
      JOIN ranked r ON r.id = a.id
      WHERE julianday(a.fetched_at) < julianday(?)
        AND r.rn > ?
        AND a.id NOT IN (SELECT article_id FROM net_read_state WHERE saved = 1)
    )`;

  const count = execOne<{ c: number }>(`${cte} SELECT COUNT(*) AS c FROM doomed`, [cutoff, keepPerSource]);
  const purged = count?.c ?? 0;
  if (purged === 0) return { purged: 0, retention_days: retentionDays };

  run(
    `${cte}
     INSERT OR IGNORE INTO net_article_tombstones (content_hash, purged_at)
     SELECT content_hash, datetime('now') FROM doomed`,
    [cutoff, keepPerSource]
  );
  // Children first, explicitly: the read state would cascade and the dedup log
  // (debug rows, no ON DELETE action) would make the delete fail on a foreign
  // key, and neither should depend on the pragma being on.
  run(
    `${cte}
     DELETE FROM net_read_state WHERE article_id IN (SELECT id FROM doomed)`,
    [cutoff, keepPerSource]
  );
  run(
    `${cte}
     DELETE FROM net_dedup_log
     WHERE article_id IN (SELECT id FROM doomed) OR duplicate_of IN (SELECT id FROM doomed)`,
    [cutoff, keepPerSource]
  );
  run(
    `${cte}
     DELETE FROM net_articles WHERE id IN (SELECT id FROM doomed)`,
    [cutoff, keepPerSource]
  );
  run(
    "DELETE FROM net_article_tombstones WHERE julianday(purged_at) < julianday('now', ?)",
    [`-${TOMBSTONE_DAYS} days`]
  );
  // Deleted rows leave free pages behind, and sql.js rewrites the whole file
  // on export: without this the first purge made the file BIGGER (41 MB -> 52).
  run('VACUUM');
  return { purged, retention_days: retentionDays };
}

export function insertArticle(
  article: Omit<NetArticle, 'id' | 'fetched_at' | 'image_url'> & { image_url?: string | null }
): NetArticle {
  const id = generateId();
  const now = new Date().toISOString();
  const matchedInterests = article.matched_interests
    ? JSON.stringify(article.matched_interests)
    : null;

  run(
    `INSERT INTO net_articles (id, source_id, title, url, snippet, author, image_url, published_at, fetched_at, content_hash, fingerprint, interest_score, matched_interests)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      article.source_id,
      article.title,
      article.url,
      article.snippet || null,
      article.author || null,
      article.image_url || null,
      article.published_at || null,
      now,
      article.content_hash,
      article.fingerprint,
      article.interest_score,
      matchedInterests,
    ]
  );

  return {
    id,
    source_id: article.source_id,
    title: article.title,
    url: article.url,
    snippet: article.snippet || null,
    author: article.author || null,
    image_url: article.image_url || null,
    published_at: article.published_at || null,
    fetched_at: now,
    content_hash: article.content_hash,
    fingerprint: article.fingerprint,
    interest_score: article.interest_score,
    matched_interests: article.matched_interests || null,
  };
}

/**
 * Give an already-stored article its lead image. Called when a fetcher sees a
 * duplicate: the item was stored before images were captured, and the feed is
 * still the authority for it. A row that already has an image is left alone —
 * the first one captured wins.
 */
export function fillMissingImage(contentHash: string, imageUrl: string): void {
  run('UPDATE net_articles SET image_url = ? WHERE content_hash = ? AND image_url IS NULL', [
    imageUrl,
    contentHash,
  ]);
}

export function logDedup(articleId: string, duplicateOf: string, reason: string): void {
  run(
    "INSERT INTO net_dedup_log (article_id, duplicate_of, reason, created_at) VALUES (?, ?, ?, datetime('now'))",
    [articleId, duplicateOf, reason]
  );
}

// --- Read State (per-user, default user) ---

export function ensureReadState(articleId: string, userId: string = DEFAULT_USER): void {
  run(
    "INSERT OR IGNORE INTO net_read_state (user_id, article_id, state, created_at, updated_at) VALUES (?, ?, 'unread', datetime('now'), datetime('now'))",
    [userId, articleId]
  );
}

// Read state and saved-ness are two independent things a row carries, so each
// writer touches only its own half: an UPSERT onto the existing row rather
// than INSERT OR REPLACE, which would set the other half back to its default
// and is how a swipe used to erase a save.
export function markRead(articleId: string, userId: string = DEFAULT_USER): void {
  run(
    `INSERT INTO net_read_state (user_id, article_id, state, read_at, created_at, updated_at)
     VALUES (?, ?, 'read', datetime('now'), datetime('now'), datetime('now'))
     ON CONFLICT(user_id, article_id) DO UPDATE SET
       state = 'read', read_at = datetime('now'), updated_at = datetime('now')`,
    [userId, articleId]
  );
}

export function markUnread(articleId: string, userId: string = DEFAULT_USER): void {
  run(
    `INSERT INTO net_read_state (user_id, article_id, state, read_at, created_at, updated_at)
     VALUES (?, ?, 'unread', NULL, datetime('now'), datetime('now'))
     ON CONFLICT(user_id, article_id) DO UPDATE SET
       state = 'unread', read_at = NULL, updated_at = datetime('now')`,
    [userId, articleId]
  );
}

export function markSaved(articleId: string, userId: string = DEFAULT_USER): void {
  run(
    `INSERT INTO net_read_state (user_id, article_id, saved, created_at, updated_at)
     VALUES (?, ?, 1, datetime('now'), datetime('now'))
     ON CONFLICT(user_id, article_id) DO UPDATE SET
       saved = 1, updated_at = datetime('now')`,
    [userId, articleId]
  );
}

export function markUnsaved(articleId: string, userId: string = DEFAULT_USER): void {
  run(
    `UPDATE net_read_state SET saved = 0, updated_at = datetime('now')
     WHERE user_id = ? AND article_id = ?`,
    [userId, articleId]
  );
}

// --- Interests ---

export function getAllInterests(): NetInterest[] {
  return execAndReturn<NetInterest>(
    'SELECT * FROM net_interests ORDER BY category, weight DESC'
  );
}

// --- Dashboard queries ---

export type DashboardState = 'all' | 'unread' | 'saved';

export interface DashboardQuery {
  limit?: number;
  offset?: number;
  userId?: string;
  state?: DashboardState;
  sourceId?: string | null;
  /**
   * Articles the client already holds. Excluded before the LIMIT, so the query
   * returns the next slice of the feed from where the client's window ends.
   * An OFFSET cannot do that here: marking an article read removes it from the
   * filtered set, so every article below it moves up one and an offset taken
   * after reading would skip the article that moved into the slot.
   */
  excludeIds?: string[];
  /**
   * The watermark a view is pinned to: only articles fetched at or before this
   * instant are eligible. A view opened at 09:00 is the feed as it was at
   * 09:00; anything the next fetch run stores is invisible to it until the
   * reader refreshes. The fetch runs every 20 minutes and the feed is in time
   * order, so every new article is the newest in it and lands at the top of
   * the very next top-up — mid-scroll, below articles hours older than
   * itself. Without the pin, a reader working through a day's feed is handed
   * new arrivals the whole time and never reaches the bottom. Inclusive: the
   * newest batch in the feed at open time is part of the snapshot.
   */
  before?: string | null;
}

export interface SourceOption {
  id: string;
  label: string;
  source_type: string;
  count: number;
}

/**
 * The WHERE fragment shared by every query that reads the feed the way the
 * dashboard does — the view, and the count of what arrived after it was
 * pinned. One builder, so the badge can never count a different population
 * from the one the view is holding back.
 *
 * The caller binds its own user_id parameter BEFORE these: it belongs to the
 * LEFT JOIN on net_read_state, which is written ahead of the WHERE clause.
 */
function articleFilter(query: DashboardQuery): { where: string[]; params: any[] } {
  const where: string[] = [];
  const params: any[] = [];
  const state = query.state ?? 'all';

  if (state === 'unread') {
    // Same rule as the UI's unread view: saved items stay in the feed until read
    where.push("COALESCE(rs.state, 'unread') <> 'read'");
  } else if (state === 'saved') {
    where.push('rs.saved = 1');
  }
  if (query.sourceId) {
    where.push('a.source_id = ?');
    params.push(query.sourceId);
  }
  if (query.excludeIds && query.excludeIds.length > 0) {
    where.push(`a.id NOT IN (${query.excludeIds.map(() => '?').join(',')})`);
    params.push(...query.excludeIds);
  }
  if (query.before) {
    // julianday() rather than a text compare: it compares parsed timestamps,
    // which is the same thing only while every row shares one shape (the
    // schema default CURRENT_TIMESTAMP is not the ISO string insertArticle
    // writes, so the two would not sort together as text).
    where.push('julianday(a.fetched_at) <= julianday(?)');
    params.push(query.before);
  }
  return { where, params };
}

/**
 * The window the dashboard shows: the feed in time order, newest first.
 *
 * The order is the article's own date (published, falling back to when it was
 * fetched) and nothing else. An earlier version ranked each source's articles
 * (source_rank 1 = its newest) and filled the window round-robin — every
 * source's newest, then everyone's second newest — so that one high-volume
 * source could not take the whole window. That did stop the crowding, and it
 * also put the sources' dates out of order: a source whose newest article is
 * months old has rank 1 like everyone else, so its old article is served
 * among the newest items, and the same jump repeats at every rank boundary.
 * A feed has to read as one list from newest to oldest, so the interleave is
 * gone; the batching is now the reader's own scrolling.
 *
 * Paging is by the client's exclusion list rather than by OFFSET (see
 * DashboardQuery.excludeIds). The order is a total order on (date, id), so
 * removing the articles already shown cannot move one that is left.
 */
export function getDashboardArticles(
  query: DashboardQuery = {}
): Array<NetArticle & { state: string; saved: number; read_at: string | null; source_label: string }> {
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 500);
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0);
  const userId = query.userId ?? DEFAULT_USER;

  const { where, params: filterParams } = articleFilter(query);
  const params: any[] = [userId, ...filterParams, limit, offset];

  return execAndReturn<NetArticle & { state: string; saved: number; read_at: string | null; source_label: string }>(
    `SELECT a.id, a.source_id, a.title, a.url, a.snippet, a.author, a.image_url, a.published_at,
            a.fetched_at, a.content_hash, a.fingerprint, a.interest_score, a.matched_interests,
            COALESCE(rs.state, 'unread') AS state,
            COALESCE(rs.saved, 0) AS saved,
            rs.read_at AS read_at,
            s.label AS source_label
       FROM net_articles a
       JOIN net_sources s ON s.id = a.source_id AND s.enabled = 1
       LEFT JOIN net_read_state rs ON rs.article_id = a.id AND rs.user_id = ?
       ${where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY julianday(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC
      LIMIT ? OFFSET ?`,
    params
  );
}

/**
 * The instant the feed stands at — the newest arrival in it, which is what a
 * view pins itself to when it opens (see DashboardQuery.before).
 *
 * Read from the row that holds the latest timestamp rather than MAX(fetched_at)
 * as text: the text maximum of mixed timestamp shapes is not the latest one.
 * Null only when there are no articles at all.
 */
export function getFeedSnapshot(): string | null {
  const row = execOne<{ fetched_at: string }>(
    'SELECT fetched_at FROM net_articles ORDER BY julianday(fetched_at) DESC LIMIT 1'
  );
  return row?.fetched_at ?? null;
}

/**
 * How many articles have arrived since a view pinned its watermark: exactly
 * the articles that view is holding back from the reader, filtered the same
 * way the view is. Drives the "N new" badge on the refresh button.
 */
export function countNewSince(
  before: string,
  query: Omit<DashboardQuery, 'limit' | 'offset' | 'excludeIds' | 'before'> = {}
): number {
  const userId = query.userId ?? DEFAULT_USER;
  const { where, params } = articleFilter(query);
  where.push('julianday(a.fetched_at) > julianday(?)');
  params.push(before);

  const row = execOne<{ c: number }>(
    `SELECT COUNT(*) AS c
       FROM net_articles a
       JOIN net_sources s ON s.id = a.source_id AND s.enabled = 1
       LEFT JOIN net_read_state rs ON rs.article_id = a.id AND rs.user_id = ?
       WHERE ${where.join(' AND ')}`,
    [userId, ...params]
  );
  return row?.c ?? 0;
}

// Runs a query the database actually has to answer. A health check that only
// proves Express is listening reported healthy through the whole of the
// 2026-12-19 outage, when the sql.js handle was closed and every route 500'd.
export function pingDatabase(): { articles: number } {
  const row = execOne<{ c: number }>('SELECT COUNT(*) AS c FROM net_articles');
  return { articles: row?.c ?? 0 };
}

export function getArticleStats(userId: string = DEFAULT_USER): { total: number; unread: number; saved: number } {
  const totalRow = execOne<{ c: number }>(
    `SELECT COUNT(*) as c FROM net_articles a
     JOIN net_sources s ON s.id = a.source_id AND s.enabled = 1`
  );
  const unreadRow = execOne<{ c: number }>(
    `SELECT COUNT(*) as c FROM net_articles a
     JOIN net_sources s ON s.id = a.source_id AND s.enabled = 1
     LEFT JOIN net_read_state rs ON rs.article_id = a.id AND rs.user_id = ?
     WHERE COALESCE(rs.state, 'unread') <> 'read'`,
    [userId]
  );
  const savedRow = execOne<{ c: number }>(
    `SELECT COUNT(*) as c FROM net_read_state rs
     JOIN net_articles a ON a.id = rs.article_id
     JOIN net_sources s ON s.id = a.source_id AND s.enabled = 1
     WHERE rs.saved = 1 AND rs.user_id = ?`,
    [userId]
  );
  return {
    total: totalRow?.c || 0,
    unread: unreadRow?.c || 0,
    saved: savedRow?.c || 0,
  };
}

/** Enabled sources with how many articles each has in the current state filter. */
export function getSourceList(
  userId: string = DEFAULT_USER,
  state: DashboardState = 'all',
  before: string | null = null
): SourceOption[] {
  // The state filter belongs inside the COUNT, not in WHERE: a WHERE clause on
  // the read-state join drops every source that has nothing in this view,
  // which is how the saved view ended up offering no sources at all.
  //
  // Every branch tests a.id as well as the read state. The article join is a
  // LEFT JOIN, so a source with no articles still contributes one row with
  // every a.* and rs.* column NULL — and COALESCE(rs.state, 'unread') turns
  // that NULL into 'unread', which is not 'read'. Without a.id IS NOT NULL the
  // unread count therefore reads 1 for a source that has nothing at all,
  // offering a source that opens on an empty list.
  const counted =
    state === 'unread'
      ? "COUNT(CASE WHEN a.id IS NOT NULL AND COALESCE(rs.state, 'unread') <> 'read' THEN 1 END)"
      : state === 'saved'
        ? "COUNT(CASE WHEN a.id IS NOT NULL AND rs.saved = 1 THEN 1 END)"
        : 'COUNT(a.id)';

  // A pinned view counts only what it can show: with a watermark, the newest
  // arrivals sit outside its snapshot, so counting them would offer a source
  // with N articles and then hand the reader fewer.
  const params: any[] = [];
  let joinBefore = '';
  if (before) {
    // bound before userId: the articles join is written ahead of the read-state join
    joinBefore = 'AND julianday(a.fetched_at) <= julianday(?)';
    params.push(before);
  }
  params.push(userId);

  return execAndReturn<SourceOption>(
    `SELECT s.id AS id, s.label AS label, s.source_type AS source_type, ${counted} AS count
     FROM net_sources s
     LEFT JOIN net_articles a ON a.source_id = s.id ${joinBefore}
     LEFT JOIN net_read_state rs ON rs.article_id = a.id AND rs.user_id = ?
     WHERE s.enabled = 1
     GROUP BY s.id
     ORDER BY s.label COLLATE NOCASE`,
    params
  );
}

// --- Helpers ---

function generateId(): string {
  const hex = Array.from({ length: 16 }, () =>
    Math.floor(Math.random() * 16).toString(16)
  ).join('');
  return hex;
}

export function rotateUserToken(userId: string): { id: string; username: string; token: string } | null {
  const user = getUserById(userId);
  if (!user) return null;
  const token = generateToken();
  run(`UPDATE net_users SET token = ? WHERE id = ?`, [token, userId]);
  return { id: user.id, username: user.username, token };
}
