import RssParser from 'rss-parser';
import type { NetSource } from '../types';
import { hashUrl, hashContent, cleanSnippet } from '../classifier/classifier';
import type { InterestClassifier } from '../classifier/classifier';
import {
  articleExistsByHash,
  articleExistsByFingerprint,
  insertArticle,
  ensureReadState,
  fillMissingImage,
  logDedup,
} from '../server/db';
import { imageFromRssItem } from './images';
import { fetchFeedXml } from './feed-fetch';

const parser = new RssParser({
  timeout: 15000,
  headers: {
    'User-Agent': 'Net/0.1 (Doom Scroll Antidote; +https://net.lxg2it.com)',
  },
  // rss-parser drops the media:* namespace unless asked for it, and the image
  // is carried there for most feeds. keepArray leaves the raw xml2js nodes
  // (with their $ attributes) intact for the image extractor to walk.
  customFields: {
    item: [
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ['media:group', 'mediaGroup', { keepArray: true }],
      ['itunes:image', 'itunesImage', { keepArray: true }],
    ],
  },
});

/**
 * rss-parser's isoDate is not always filled, and its pubDate is whatever the
 * feed put there — an empty string, or on a few feeds (Google AI Blog) a value
 * whose toString throws. A bad date must cost this item's date, not the whole
 * source's fetch, so each candidate is checked before it is used.
 */
function toIsoDate(item: RssParser.Item): string | null {
  for (const candidate of [item.isoDate, item.pubDate]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

/**
 * rss-parser parses an <author> that looks structured into { name, email },
 * so item.author is not always a string. Bound as a SQL parameter an object
 * throws "Cannot convert object to primitive value" and takes the whole
 * source down with it (Google AI Blog, every cycle), so the author is reduced
 * to a name here.
 */
function toAuthor(item: RssParser.Item): string | null {
  const raw = item as RssParser.Item & { author?: unknown };
  for (const candidate of [raw.creator, raw.author]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    const name = (candidate as { name?: unknown } | undefined)?.name;
    if (typeof name === 'string' && name.trim() !== '') return name.trim();
  }
  return null;
}

interface RawArticle {
  title: string;
  url: string;
  snippet: string | null;
  author: string | null;
  published_at: string | null;
  image_url: string | null;
}

export async function fetchRssSource(
  source: NetSource,
  classifier: InterestClassifier,
): Promise<{ found: number; new: number; duplicate: number; error?: string }> {
  const url = source.config.url as string;
  const limit = (source.config.limit as number) || 30;

  try {
    // Fetched here rather than by parser.parseURL so that cookies set in a
    // redirect chain are carried back to the feed (nature.com). The parser
    // only parses the XML.
    const xml = await fetchFeedXml(url);
    const feed = await parser.parseString(xml);

    if (!feed.items || feed.items.length === 0) {
      return { found: 0, new: 0, duplicate: 0 };
    }

    // Extract and score articles
    const articles: RawArticle[] = feed.items.slice(0, limit).map((item) => ({
      title: item.title || 'Untitled',
      url: item.link || '',
      snippet: cleanSnippet(item.contentSnippet || item.content || null),
      author: toAuthor(item),
      published_at: toIsoDate(item),
      image_url: imageFromRssItem(item, item.link || null),
    }));

    let newCount = 0;
    let dupCount = 0;

    for (const article of articles) {
      if (!article.url) continue;

      const contentHash = hashUrl(article.url);
      const fingerprint = hashContent(article.title, article.snippet);

      // Check for duplicates
      if (articleExistsByHash(contentHash)) {
        // An article stored before images were captured gets one here, while
        // the feed still carries the item (no-op once it has one).
        if (article.image_url) fillMissingImage(contentHash, article.image_url);
        dupCount++;
        continue;
      }
      if (articleExistsByFingerprint(fingerprint)) {
        dupCount++;
        continue;
      }

      // Score interest
      const { score, matched, categories } = classifier.score(article.title, article.snippet);

      // Insert
      const inserted = insertArticle({
        source_id: source.id,
        title: article.title,
        url: article.url,
        snippet: article.snippet,
        author: article.author,
        published_at: article.published_at,
        content_hash: contentHash,
        fingerprint,
        interest_score: score,
        matched_interests: matched,
        image_url: article.image_url,
      });

      ensureReadState(inserted.id);
      newCount++;
    }

    return { found: articles.length, new: newCount, duplicate: dupCount };
  } catch (err: any) {
    return { found: 0, new: 0, duplicate: 0, error: err.message || String(err) };
  }
}
