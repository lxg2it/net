/**
 * Fetch orchestrator: runs all enabled sources and records results.
 * This can be invoked via the API or a cron job.
 */

import {
  getEnabledSources,
  getAllInterests,
  updateSourceLastFetched,
  incrementSourceErrorCount,
  beginSaveBatch,
  endSaveBatch,
  purgeOldArticles,
} from '../server/db';
import { InterestClassifier } from '../classifier/classifier';
import { fetchRssSource } from './rss';
import { fetchRedditSource } from './reddit';
import { fetchHackerNewsSource } from './hackernews';
import type { FetchResult, FetchJob, NetSource } from '../types';

/** Non-Reddit sources run in a small pool — they're independent hosts. */
const RSS_CONCURRENCY = 4;

/**
 * Reddit runs sequentially with a gap: every subreddit goes through the one
 * OAuth client, whose budget is per client (600 requests / 10 min, ~100/min).
 * One request every ~1.1s stays far inside it while still refreshing every
 * subreddit each cycle.
 */
const REDDIT_GAP_MS = 1100;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchOneSource(
  source: NetSource,
  classifier: InterestClassifier,
): Promise<FetchResult> {
  console.log(`[net] Fetching: ${source.label} (${source.source_type})`);

  let result: { found: number; new: number; duplicate: number; error?: string };

  try {
    switch (source.source_type) {
      case 'rss':
        result = await fetchRssSource(source, classifier);
        break;
      case 'reddit':
        result = await fetchRedditSource(source, classifier);
        break;
      case 'hackernews':
        result = await fetchHackerNewsSource(source, classifier);
        break;
      default:
        result = { found: 0, new: 0, duplicate: 0, error: `Unknown source type: ${source.source_type}` };
    }
  } catch (err: any) {
    result = { found: 0, new: 0, duplicate: 0, error: err.message || String(err) };
  }

  if (result.error) {
    incrementSourceErrorCount(source.id);
    console.error(`[net] Error fetching ${source.label}: ${result.error}`);
  } else {
    updateSourceLastFetched(source.id);
    console.log(`[net] ${source.label}: ${result.new} new, ${result.duplicate} dup of ${result.found} found`);
  }

  return {
    source_id: source.id,
    articles_found: result.found,
    articles_new: result.new,
    articles_duplicate: result.duplicate,
    error: result.error,
  };
}

let inFlight: Promise<FetchJob> | null = null;

/**
 * Only one run at a time. A cycle now takes a few minutes (70 sources, Reddit
 * paced at ~1.1s), which is long enough for the 20-minute timer and a manual
 * POST /api/fetch to overlap — and two runs would fetch the same sources twice
 * for nothing. A second caller joins the run already going rather than
 * starting another.
 */
export function runFetchAll(): Promise<FetchJob> {
  if (!inFlight) {
    inFlight = runFetchAllOnce().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function runFetchAllOnce(): Promise<FetchJob> {
  const startedAt = new Date().toISOString();
  const allSources = getEnabledSources();
  const interests = getAllInterests();
  const classifier = new InterestClassifier(interests);

  const redditSources = allSources.filter(s => s.source_type === 'reddit');
  const otherSources = allSources.filter(s => s.source_type !== 'reddit');

  const results: FetchResult[] = [];

  // One file write for the whole run instead of one per INSERT
  beginSaveBatch();
  try {
    // Non-Reddit sources: bounded worker pool
    let nextIndex = 0;
    const worker = async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= otherSources.length) return;
        results.push(await fetchOneSource(otherSources[idx], classifier));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RSS_CONCURRENCY, otherSources.length) }, () => worker())
    );

    // Reddit sources: all of them, sequentially, inside the client's rate budget
    for (let i = 0; i < redditSources.length; i++) {
      if (i > 0) await sleep(REDDIT_GAP_MS + Math.random() * 300);
      results.push(await fetchOneSource(redditSources[i], classifier));
    }

    // Retention: age out the working set (saved and each source's newest
    // KEEP_PER_SOURCE survive) in the same batch as the fetch, so it costs one
    // file write. RETENTION_DAYS=0 disables it.
    const retentionDays = Number(process.env.RETENTION_DAYS ?? 30);
    const purge = purgeOldArticles(retentionDays);
    if (purge.purged > 0) {
      console.log(`[net] Retention: purged ${purge.purged} articles older than ${purge.retention_days} days`);
    }
  } finally {
    endSaveBatch();
  }

  // Report in source order regardless of which worker finished first
  const bySource = new Map(results.map(r => [r.source_id, r]));
  const ordered = allSources
    .map(s => bySource.get(s.id))
    .filter((r): r is FetchResult => !!r);

  const job: FetchJob = {
    id: `fetch-${Date.now()}`,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    total_sources: ordered.length,
    completed_sources: ordered.length,
    results: ordered,
  };

  const totalNew = ordered.reduce((sum, r) => sum + r.articles_new, 0);
  const failed = ordered.filter(r => r.error).length;
  console.log(
    `[net] Fetch complete: ${totalNew} new articles across ${ordered.length} sources` +
      (failed > 0 ? ` (${failed} failed)` : '')
  );

  return job;
}
