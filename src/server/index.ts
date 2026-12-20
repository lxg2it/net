import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { getDashboardArticles, getSourceList, getArticleStats, pingDatabase, markRead, markSaved, markUnsaved, markUnread, initDb, getUserByToken, createUser, listUsers, deleteUser, getUserByUsername, rotateUserToken, getFeedSnapshot, countNewSince } from './db';
import type { DashboardState } from './db';
import { runFetchAll } from '../fetchers/orchestrator';
import type { DashboardData } from '../types';

const app = express();
const PORT = parseInt(process.env.PORT || '3006', 10);

app.use(cors());
app.use(express.json());

// Auth middleware — extracts user from ?t= param or net_token cookie
declare global {
  namespace Express {
    interface Request {
      userId?: string;
      username?: string;
      authenticated?: boolean;
    }
  }
}

function authMiddleware(req: express.Request, res: express.Response, next: express.NextFunction): void {
  // Check query param first, then cookie
  const token = (req.query.t as string) ||
    (req.headers.cookie ? parseCookies(req.headers.cookie)['net_token'] : null);

  if (token) {
    const user = getUserByToken(token);
    if (user) {
      req.userId = user.id;
      req.username = user.username;
      req.authenticated = true;
      // If authed via query param, set persistent cookie
      if (req.query.t) {
        res.cookie('net_token', token, {
          maxAge: 365 * 24 * 60 * 60 * 1000,
          httpOnly: true,
          sameSite: 'lax',
          secure: true,
        });
      }
      return next();
    }
  }
  // Fall back to default user
  req.userId = 'default';
  req.username = 'scott';
  req.authenticated = false;
  next();
}

// Admin middleware — requires a valid token for the 'scott' (default) user.
// Prevents the unauthenticated fallback from gaining admin access.
function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!req.authenticated || req.username !== 'scott') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  header.split(';').forEach(c => {
    const eq = c.indexOf('=');
    if (eq > 0) cookies[c.substring(0, eq).trim()] = c.substring(eq + 1).trim();
  });
  return cookies;
}

app.use(authMiddleware);

// Serve static files from public/ (index.html is handled below, where its
// asset URLs get their cache-busting stamp)
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
app.use(express.static(PUBLIC_DIR, { index: false }));

// Cache-busting stamp for the two assets, from their content. The build used
// to rewrite public/index.html instead, which left a tracked file dirty on the
// server after every deploy and made the next `git pull` refuse to merge.
function assetStamp(): string {
  const h = crypto.createHash('sha1');
  for (const rel of ['js/app.js', 'css/style.css']) {
    h.update(fs.readFileSync(path.join(PUBLIC_DIR, rel)));
  }
  return h.digest('hex').slice(0, 7);
}

function sendIndex(res: express.Response): void {
  const html = fs
    .readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
    .replace(/(\/(?:css\/style\.css|js\/app\.js)\?v=)[^"]*/g, `$1${assetStamp()}`);
  res.type('html').send(html);
}

// --- API Routes ---

// GET /api/me — current user info
app.get('/api/me', (req, res) => {
  res.json({ user_id: req.userId, username: req.username, is_admin: req.authenticated && req.username === 'scott' });
});

// --- Admin: user management ---

// GET /api/admin/users — list all users (admin only)
app.get('/api/admin/users', requireAdmin, (req, res) => {
  res.json({ users: listUsers() });
});

// POST /api/admin/users — create a new user with a fresh token (admin only)
app.post('/api/admin/users', requireAdmin, (req, res) => {
  const { username, display_name } = req.body || {};
  if (!username || typeof username !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(username)) {
    res.status(400).json({ error: 'Username must be 1-32 chars of a-z, A-Z, 0-9, _ or -' });
    return;
  }
  if (getUserByUsername(username)) {
    res.status(409).json({ error: 'Username already exists' });
    return;
  }
  const displayName = typeof display_name === 'string' && display_name.trim()
    ? display_name.trim().slice(0, 64)
    : null;
  const user = createUser(username, displayName);
  res.json({ user });
});

// DELETE /api/admin/users/:id — remove a user and their read state (admin only)
app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  if (id === 'default') {
    res.status(400).json({ error: 'Cannot delete the default admin user' });
    return;
  }
  if (deleteUser(id)) {
    res.json({ ok: true });
  } else {
    res.status(404).json({ error: 'User not found' });
  }
});

// POST /api/admin/users/:id/rotate-token — rotate a user's token (admin only)
app.post('/api/admin/users/:id/rotate-token', requireAdmin, (req, res) => {
  const { id } = req.params;
  if (id === 'default') {
    res.status(400).json({ error: 'Cannot rotate the default admin token via this endpoint (would lock out all existing logins)' });
    return;
  }
  const user = rotateUserToken(id);
  if (user) {
    res.json({ user });
  } else {
    res.status(404).json({ error: 'User not found' });
  }
});

function parseStateFilter(raw: unknown): DashboardState {
  return raw === 'unread' || raw === 'saved' ? raw : 'all';
}

// The watermark a view sends back as `before` (or `snapshot` on the way out).
// It round-trips through a browser, so it is parsed and normalised rather than
// handed straight to julianday(): a value that will not parse compares against
// NULL and would return an empty feed, which reads as "nothing to read" rather
// than as a bad parameter. Unusable means no pin — the view gets a fresh
// snapshot, the same as a refresh.
function parseSnapshot(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// A whole loaded window is sent with every top-up; past this the request is
// refused rather than silently truncated, because a dropped id comes back as a
// duplicate and looks like the end of the feed.
const MAX_EXCLUDE_IDS = 1000;

type DashboardArticle = DashboardData['articles'][number];

function serializeArticles(rows: ReturnType<typeof getDashboardArticles>): DashboardArticle[] {
  return rows.map(a => ({
    ...a,
    state: a.state as 'unread' | 'read',
    saved: !!a.saved,
    matched_interests: typeof a.matched_interests === 'string'
      ? JSON.parse(a.matched_interests)
      : a.matched_interests,
  }));
}

// GET /api/dashboard — main dashboard data
//
// With no `before` the view opens on the feed as it is now: the snapshot is
// taken FIRST and the window read through it, so the batch that arrives a
// millisecond later belongs to the next refresh rather than to this view.
app.get('/api/dashboard', (req, res) => {
  try {
    const limit = parseInt(req.query.limit as string) || 50;
    const offset = parseInt(req.query.offset as string) || 0;
    const state = parseStateFilter(req.query.state);
    const sourceId = (req.query.source as string) || null;
    const pinned = parseSnapshot(req.query.before);
    const snapshot = pinned ?? getFeedSnapshot();

    const articles = getDashboardArticles({ limit, offset, userId: req.userId!, state, sourceId, before: snapshot });
    const stats = getArticleStats(req.userId!);
    const sources = getSourceList(req.userId!, state, snapshot);
    const newer = pinned ? countNewSince(pinned, { userId: req.userId!, state, sourceId }) : 0;

    const data: DashboardData = {
      total_unread: stats.unread,
      total_saved: stats.saved,
      articles: serializeArticles(articles),
      sources,
      snapshot,
      newer,
    };

    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/dashboard/more — the next slice of the feed, skipping the articles
// the client already holds. A POST because the exclusion list is the client's
// whole loaded window (a GET query string would outgrow its limit).
app.post('/api/dashboard/more', (req, res) => {
  try {
    const body = req.body || {};
    const limit = Math.min(Math.max(parseInt(String(body.limit ?? ''), 10) || 20, 1), 100);
    const state = parseStateFilter(body.state);
    const sourceId = typeof body.source === 'string' && body.source ? body.source : null;
    const rawExclude: unknown[] = Array.isArray(body.exclude) ? body.exclude : [];
    const excludeIds: string[] = [...new Set(rawExclude.filter((id): id is string => typeof id === 'string'))];
    if (excludeIds.length > MAX_EXCLUDE_IDS) {
      return res.status(400).json({ error: `exclude is limited to ${MAX_EXCLUDE_IDS} ids (got ${excludeIds.length})` });
    }
    // The watermark the view opened with, so a top-up continues the feed the
    // reader is in rather than the one the server has now.
    const before = parseSnapshot(body.before);

    const articles = getDashboardArticles({
      limit,
      offset: 0,
      userId: req.userId!,
      state,
      sourceId,
      excludeIds,
      before,
    });
    const newer = before ? countNewSince(before, { userId: req.userId!, state, sourceId }) : 0;
    res.json({ articles: serializeArticles(articles), newer });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/newer — how many articles have arrived since a view was pinned,
// for the badge on the refresh button. The page asks when it becomes visible
// again after being hidden, which is the moment a reader who left the tab
// comes back to it.
app.get('/api/newer', (req, res) => {
  try {
    const before = parseSnapshot(req.query.before);
    if (!before) return res.json({ newer: 0 });
    const state = parseStateFilter(req.query.state);
    const sourceId = (req.query.source as string) || null;
    res.json({ newer: countNewSince(before, { userId: req.userId!, state, sourceId }) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/articles — paginated article list
app.get('/api/articles', (req, res) => {
  try {
    const limit = parseInt(req.query.limit as string) || 50;
    const offset = parseInt(req.query.offset as string) || 0;
    const state = parseStateFilter(req.query.state);
    const sourceId = (req.query.source as string) || null;

    const articles = getDashboardArticles({ limit, offset, userId: req.userId!, state, sourceId });
    res.json(articles);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stats — quick stats
app.get('/api/stats', (req, res) => {
  try {
    const stats = getArticleStats(req.userId!);
    res.json(stats);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/health — a liveness check that touches the database. The server
// answered connections happily for 11 hours on 2026-12-19 while every query
// failed with "bad parameter or other API misuse", so "the process is up" is
// not the question this answers.
app.get('/api/health', (req, res) => {
  try {
    const { articles } = pingDatabase();
    res.json({ ok: true, articles });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/mark-read — mark article(s) as read
app.post('/api/mark-read', (req, res) => {
  try {
    const { article_ids } = req.body;
    if (!article_ids || !Array.isArray(article_ids)) {
      return res.status(400).json({ error: 'article_ids array required' });
    }
    for (const id of article_ids) {
      markRead(id, req.userId!);
    }
    res.json({ marked: article_ids.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mark-unread — mark article(s) as unread
app.post('/api/mark-unread', (req, res) => {
  try {
    const { article_ids } = req.body;
    if (!article_ids || !Array.isArray(article_ids)) {
      return res.status(400).json({ error: 'article_ids array required' });
    }
    for (const id of article_ids) {
      markUnread(id, req.userId!);
    }
    res.json({ marked: article_ids.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/save — save article(s). Saving and reading are independent: this
// leaves the article's read state alone, and marking it read later leaves it
// saved.
app.post('/api/save', (req, res) => {
  try {
    const { article_ids } = req.body;
    if (!article_ids || !Array.isArray(article_ids)) {
      return res.status(400).json({ error: 'article_ids array required' });
    }
    for (const id of article_ids) {
      markSaved(id, req.userId!);
    }
    res.json({ saved: article_ids.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/unsave — take article(s) off the saved list, leaving read state alone
app.post('/api/unsave', (req, res) => {
  try {
    const { article_ids } = req.body;
    if (!article_ids || !Array.isArray(article_ids)) {
      return res.status(400).json({ error: 'article_ids array required' });
    }
    for (const id of article_ids) {
      markUnsaved(id, req.userId!);
    }
    res.json({ unsaved: article_ids.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/fetch — trigger a fetch run
app.post('/api/fetch', async (req, res) => {
  try {
    const job = await runFetchAll();
    res.json(job);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Serve index.html for all other routes (SPA-like)
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  sendIndex(res);
});

// Auto-fetch scheduler — runs periodically to keep articles fresh
// Default 15 minutes, configurable via FETCH_INTERVAL_MINUTES env var
let fetchTimer: ReturnType<typeof setTimeout> | null = null;
let isFetching = false;
let consecutiveFailures = 0;
const MAX_BACKOFF_MIN = 120; // max backoff: 2 hours

function scheduleNextFetch(): void {
  const baseIntervalMin = parseInt(process.env.FETCH_INTERVAL_MINUTES || '15', 10);
  // Exponential backoff: baseInterval * 2^failures, capped at MAX_BACKOFF_MIN
  const backoff = Math.min(baseIntervalMin * Math.pow(2, consecutiveFailures), MAX_BACKOFF_MIN);
  const intervalMs = backoff * 60 * 1000;

  fetchTimer = setTimeout(async () => {
    if (isFetching) {
      console.log('[net] Skipping auto-fetch — previous run still in progress');
      scheduleNextFetch();
      return;
    }

    isFetching = true;
    try {
      console.log('[net] Auto-fetch starting...');
      const job = await runFetchAll();
      const totalNew = job.results.reduce((sum: number, r: any) => sum + r.articles_new, 0);
      console.log(`[net] Auto-fetch complete: ${totalNew} new articles`);
      consecutiveFailures = 0; // Reset on success
    } catch (err: any) {
      consecutiveFailures++;
      const nextBackoff = Math.min(baseIntervalMin * Math.pow(2, consecutiveFailures), MAX_BACKOFF_MIN);
      console.error(`[net] Auto-fetch failed (${consecutiveFailures} consecutive): ${err.message}. Next attempt in ${nextBackoff}min`);
    } finally {
      isFetching = false;
      scheduleNextFetch();
    }
  }, intervalMs);
}

async function start() {
  await initDb();
  app.listen(PORT, () => {
    console.log(`🕸️  Net running on http://localhost:${PORT}`);
    const intervalMin = parseInt(process.env.FETCH_INTERVAL_MINUTES || '15', 10);
    console.log(`[net] Auto-fetch every ${intervalMin} minutes`);

    // Run first fetch after 10 seconds, then schedule recurring
    setTimeout(async () => {
      if (!isFetching) {
        isFetching = true;
        try {
          console.log('[net] Auto-fetch starting...');
          const job = await runFetchAll();
          const totalNew = job.results.reduce((sum, r) => sum + r.articles_new, 0);
          console.log(`[net] Auto-fetch complete: ${totalNew} new articles`);
        } catch (err: any) {
          console.error('[net] Auto-fetch failed:', err.message);
        } finally {
          isFetching = false;
          scheduleNextFetch();
        }
      }
    }, 10_000);
  });
}

start().catch(err => {
  console.error('Failed to start Net:', err);
  process.exit(1);
});

export default app;
