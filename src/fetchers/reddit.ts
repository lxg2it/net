import fetch from 'node-fetch';
import type { NetSource } from '../types';
import { hashUrl, hashContent, cleanSnippet } from '../classifier/classifier';
import type { InterestClassifier } from '../classifier/classifier';
import {
  articleExistsByHash,
  articleExistsByFingerprint,
  insertArticle,
  ensureReadState,
  fillMissingImage,
} from '../server/db';
import { imageFromRedditPost } from './images';
import type { RedditImagePost } from './images';

/**
 * Reddit fetcher over the OAuth API (client_credentials grant).
 *
 * The anonymous .rss endpoints and the JSON API now answer 403 from this IP —
 * every Reddit source had been failing on every cycle. OAuth with the
 * installed-app credentials we already hold gives a bearer token and a much
 * larger budget than the anonymous endpoints ever did, so all subreddits are
 * fetched every cycle (no rotation).
 *
 * Listing choice: `hot`. Reddit's own ranking is the signal we do not have
 * ourselves — /new would put whatever was just posted at the top of every
 * subreddit's turn in the window.
 */

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const API_BASE = 'https://oauth.reddit.com';

const CLIENT_ID = process.env.REDDIT_CLIENT_ID || '';
const CLIENT_SECRET = process.env.REDDIT_CLIENT_SECRET || '';
const USER_AGENT =
  process.env.REDDIT_USER_AGENT || 'Net/0.1 (Doom Scroll Antidote; +https://net.lxg2it.com)';

interface CachedToken {
  token: string;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;

async function getAccessToken(forceRefresh: boolean = false): Promise<string> {
  if (!forceRefresh && cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error('Reddit OAuth not configured: set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET');
  }

  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    timeout: 20000,
  });

  if (!res.ok) {
    throw new Error(`Reddit token request failed: HTTP ${res.status}`);
  }

  const body = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
  if (!body.access_token) {
    throw new Error(`Reddit token response had no access_token (${body.error || 'no error field'})`);
  }

  // Expire a minute early so an in-flight request never uses a dead token
  const ttlSeconds = Math.max(60, (body.expires_in || 3600) - 60);
  cachedToken = { token: body.access_token, expiresAt: Date.now() + ttlSeconds * 1000 };
  return cachedToken.token;
}

interface RedditPost extends RedditImagePost {
  title?: string;
  permalink?: string;
  selftext?: string;
  author?: string;
  created_utc?: number;
  stickied?: boolean;
  removed_by_category?: string | null;
}

async function fetchHotListing(subreddit: string, limit: number, token: string) {
  const url = `${API_BASE}/r/${encodeURIComponent(subreddit)}/hot?limit=${limit}&raw_json=1`;
  return fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': USER_AGENT,
    },
    timeout: 20000,
  });
}

export async function fetchRedditSource(
  source: NetSource,
  classifier: InterestClassifier,
): Promise<{ found: number; new: number; duplicate: number; error?: string }> {
  const subreddit = source.config.subreddit as string;
  const limit = (source.config.limit as number) || 25;

  if (!subreddit) {
    return { found: 0, new: 0, duplicate: 0, error: 'source config has no subreddit' };
  }

  try {
    let token = await getAccessToken();
    let res = await fetchHotListing(subreddit, limit, token);

    // A cached token can be revoked or expire early — retry once with a fresh one
    if (res.status === 401) {
      token = await getAccessToken(true);
      res = await fetchHotListing(subreddit, limit, token);
    }

    if (!res.ok) {
      return { found: 0, new: 0, duplicate: 0, error: `Reddit HTTP ${res.status}` };
    }

    const json = (await res.json()) as {
      data?: { children?: Array<{ data?: RedditPost }> };
    };
    const children = json?.data?.children || [];
    if (children.length === 0) {
      return { found: 0, new: 0, duplicate: 0 };
    }

    let newCount = 0;
    let dupCount = 0;
    let foundCount = 0;

    for (const child of children) {
      const post = child.data;
      if (!post || !post.title || !post.permalink) continue;
      // Sticky threads are megathreads and announcements; they never age out
      if (post.stickied) continue;
      if (post.removed_by_category || post.author === '[deleted]') continue;

      // Always link to the permalink — same URL the old .rss feed produced,
      // so already-stored posts keep deduplicating across the switch.
      const link = `https://www.reddit.com${post.permalink}`;
      foundCount++;

      const contentHash = hashUrl(link);
      const imageUrl = imageFromRedditPost(post);
      if (articleExistsByHash(contentHash)) {
        // Posts stored before images were captured get one here, while they
        // still sit in the listing (no-op once it has one).
        if (imageUrl) fillMissingImage(contentHash, imageUrl);
        dupCount++;
        continue;
      }

      const title = post.title;
      const snippet = cleanSnippet(post.selftext || null);
      const fingerprint = hashContent(title, snippet);
      if (articleExistsByFingerprint(fingerprint)) {
        dupCount++;
        continue;
      }

      const { score, matched } = classifier.score(title, snippet);

      const inserted = insertArticle({
        source_id: source.id,
        title,
        url: link,
        snippet,
        author: post.author || null,
        published_at: post.created_utc ? new Date(post.created_utc * 1000).toISOString() : null,
        content_hash: contentHash,
        fingerprint,
        interest_score: score,
        matched_interests: matched,
        image_url: imageUrl,
      });

      ensureReadState(inserted.id);
      newCount++;
    }

    return { found: foundCount, new: newCount, duplicate: dupCount };
  } catch (err: any) {
    return { found: 0, new: 0, duplicate: 0, error: err.message || String(err) };
  }
}
