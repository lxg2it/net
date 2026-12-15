/**
 * Lead-image extraction.
 *
 * Every source exposes its picture differently. Reddit's JSON has a preview
 * block with a ladder of resized variants; RSS feeds scatter the same thing
 * across media:thumbnail, media:content, media:group, enclosure,
 * itunes:image, or just an <img> at the top of the description. This module is
 * the one place that knows those shapes, so a fetcher only ever asks for "the
 * image for this item" and gets a URL or null.
 *
 * Only a URL is stored — the browser loads it from the publisher directly.
 * Anything malformed, non-http, or absurdly long is dropped here rather than
 * at render time, so one bad field can only cost that article its thumbnail.
 */
import type RssParser from 'rss-parser';

type XmlNode = { $?: Record<string, string> } & Record<string, unknown>;

interface Candidate {
  url: string;
  width: number | null;
}

const MAX_IMAGE_URL_LENGTH = 2048;

/**
 * The card thumbnail is ~80 px wide, so ~320 px is sharp on a phone's retina
 * screen. Feeds routinely offer 140 px through 2500 px variants of the same
 * picture; asking for something near the target keeps a page of 100 cards to
 * a few megabytes instead of tens.
 */
const TARGET_WIDTH = 320;

/** Decode the entities that survive into attribute values and HTML text. */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&#x0*26;/gi, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** An absolute http(s) URL, or null. Relative ones are resolved against `base`. */
function normalizeImageUrl(raw: string, base?: string | null): string | null {
  let url = decodeEntities(raw).trim();
  if (!url) return null;
  if (url.startsWith('//')) url = `https:${url}`;
  // data:, javascript:, blob: — none of them belong in a stored src
  if (!/^(https?:)?\/\//i.test(url)) {
    if (!base || /^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
    try {
      url = new URL(url, base).href;
    } catch {
      return null;
    }
  }
  if (url.length > MAX_IMAGE_URL_LENGTH) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return url;
}

function toWidth(value: unknown): number | null {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The candidate closest to the target width; unknown widths rank last. */
function pickByWidth(candidates: Candidate[], target: number = TARGET_WIDTH): Candidate | null {
  const sized = candidates.filter(c => c.width !== null);
  if (sized.length > 0) {
    return sized.reduce((best, c) =>
      Math.abs((c.width as number) - target) < Math.abs((best.width as number) - target) ? c : best
    );
  }
  return candidates[0] ?? null;
}

/**
 * Walk the xml2js nodes under the media:* fields. media:group nests
 * media:content and media:thumbnail inside it (ABC does this), so the walk
 * recurses rather than assuming one level.
 */
function collectMediaNodes(value: unknown, out: Array<{ node: XmlNode; from: string }>, from: string): void {
  if (Array.isArray(value)) {
    for (const v of value) collectMediaNodes(v, out, from);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const node = value as XmlNode;
  if (node.$) out.push({ node, from });
  for (const [key, child] of Object.entries(node)) {
    if (key === '$') continue;
    const childFrom = /thumbnail/i.test(key) ? 'thumbnail' : /content/i.test(key) ? 'content' : from;
    collectMediaNodes(child, out, childFrom);
  }
}

/** media:content / media:thumbnail / media:group, whatever their nesting. */
function mediaCandidates(item: Record<string, unknown>): { thumbnails: Candidate[]; contents: Candidate[] } {
  const nodes: Array<{ node: XmlNode; from: string }> = [];
  collectMediaNodes(item.mediaThumbnail, nodes, 'thumbnail');
  collectMediaNodes(item.mediaContent, nodes, 'content');
  collectMediaNodes(item.mediaGroup, nodes, 'group');

  const thumbnails: Candidate[] = [];
  const contents: Candidate[] = [];
  for (const { node, from } of nodes) {
    const attrs = node.$ || {};
    const rawUrl = attrs.url || attrs.href;
    if (!rawUrl) continue;
    const medium = (attrs.medium || '').toLowerCase();
    const type = (attrs.type || '').toLowerCase();
    // A media:content may be an audio or video enclosure; only pictures count.
    if (medium && medium !== 'image') continue;
    if (type && !type.startsWith('image/')) continue;
    const url = normalizeImageUrl(rawUrl);
    if (!url) continue;
    const candidate: Candidate = { url, width: toWidth(attrs.width) };
    if (from === 'thumbnail') thumbnails.push(candidate);
    else contents.push(candidate);
  }
  return { thumbnails, contents };
}

/** An image enclosure (podcast feeds carry audio ones — those are ignored). */
function enclosureImage(item: RssParser.Item): string | null {
  const enc = (item as { enclosure?: { url?: string; type?: string } }).enclosure;
  if (!enc || typeof enc.url !== 'string') return null;
  const type = (enc.type || '').toLowerCase();
  const looksImage = type.startsWith('image/') || /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(enc.url);
  if (!looksImage) return null;
  return normalizeImageUrl(enc.url);
}

function itunesImage(item: RssParser.Item): string | null {
  const raw = item as unknown as Record<string, unknown>;
  const nodes: XmlNode[] = [];
  const stack: unknown[] = [raw.itunesImage];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      for (const c of cur) stack.push(c);
    } else if (cur && typeof cur === 'object') {
      const node = cur as XmlNode;
      if (node.$) nodes.push(node);
      for (const [k, v] of Object.entries(node)) if (k !== '$') stack.push(v);
    }
  }
  for (const node of nodes) {
    const attrs = node.$;
    if (!attrs) continue;
    const href = attrs.href || attrs.url;
    const url = href ? normalizeImageUrl(href) : null;
    if (url) return url;
  }
  const itunes = (item as { itunes?: { image?: string } }).itunes;
  return typeof itunes?.image === 'string' ? normalizeImageUrl(itunes.image) : null;
}

/**
 * The first usable <img> in an item's HTML. Feeds with no media fields at all
 * (Krebs, Project Zero, Inside Story, Simon Willison) still almost always
 * have a lead picture inline in the description.
 */
function firstImageInHtml(html: string | null | undefined, base: string | null): string | null {
  if (!html) return null;
  const re = /<img\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const tag = match[0];
    const src = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag);
    const raw = src ? (src[1] || src[2] || src[3]) : null;
    if (!raw) continue;
    // A tracking pixel or a spacer is not a picture
    const width = toWidth(/\bwidth\s*=\s*"?(\d+)/i.exec(tag)?.[1]);
    const height = toWidth(/\bheight\s*=\s*"?(\d+)/i.exec(tag)?.[1]);
    if ((width !== null && width < 60) || (height !== null && height < 60)) continue;
    const url = normalizeImageUrl(raw, base);
    if (url) return url;
  }
  return null;
}

/** The lead image for a parsed RSS/Atom item, or null. */
export function imageFromRssItem(item: RssParser.Item, link: string | null): string | null {
  const raw = item as unknown as Record<string, unknown>;

  const { thumbnails, contents } = mediaCandidates(raw);
  // An explicit thumbnail is already sized for a card; prefer it.
  const thumb = pickByWidth(thumbnails);
  if (thumb) return thumb.url;

  const content = pickByWidth(contents);
  if (content) return content.url;

  const enclosure = enclosureImage(item);
  if (enclosure) return enclosure;

  const itunes = itunesImage(item);
  if (itunes) return itunes;

  const base = link && /^https?:\/\//i.test(link) ? link : null;
  // rss-parser keeps content:encoded under its literal namespaced key
  for (const field of [raw['content:encoded'], raw.content, raw.summary]) {
    if (typeof field !== 'string') continue;
    const found = firstImageInHtml(field, base);
    if (found) return found;
  }
  return null;
}

export interface RedditImagePost {
  thumbnail?: string;
  preview?: {
    images?: Array<{
      source?: { url?: string };
      resolutions?: Array<{ url?: string; width?: number }>;
    }>;
  };
}

/** The lead image for a Reddit post from its listing JSON, or null. */
export function imageFromRedditPost(post: RedditImagePost): string | null {
  const image = post.preview?.images?.[0];
  if (image) {
    const candidates: Candidate[] = [];
    for (const res of image.resolutions || []) {
      if (typeof res.url !== 'string') continue;
      const url = normalizeImageUrl(res.url);
      if (url) candidates.push({ url, width: toWidth(res.width) });
    }
    const picked = pickByWidth(candidates);
    if (picked) return picked.url;
    if (typeof image.source?.url === 'string') {
      const url = normalizeImageUrl(image.source.url);
      if (url) return url;
    }
  }
  // Galleries carry no preview block on the listing endpoint, only a
  // 140 px thumbnail; self posts carry the literal string "self".
  if (typeof post.thumbnail === 'string' && /^https?:\/\//i.test(post.thumbnail)) {
    return normalizeImageUrl(post.thumbnail);
  }
  return null;
}
