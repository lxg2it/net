import fetch from 'node-fetch';

/**
 * Fetch a feed over HTTP with a cookie jar across redirects.
 *
 * Some publishers gate their RSS behind a bounce through a cookie-setting
 * identity provider: nature.com answers 303 to idp.nature.com, which sets an
 * idp_session cookie and redirects back, and the feed only returns 200 when
 * that cookie is presented on the way back. rss-parser's own parseURL follows
 * Location headers but keeps no cookies, so the return leg bounces again and
 * the source fails every cycle with a status error.
 *
 * Redirects are followed manually here and any Set-Cookie seen on the way is
 * kept, scoped to its domain, and sent back to hosts within that domain.
 */

const USER_AGENT = 'Net/0.1 (Doom Scroll Antidote; +https://net.lxg2it.com)';
const MAX_REDIRECTS = 10;
const ACCEPT = 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8';

interface Cookie {
  name: string;
  value: string;
  domain: string;
}

/** A leading dot on a Domain attribute means "this domain and below". */
function normaliseDomain(domain: string): string {
  return domain.replace(/^\./, '').toLowerCase();
}

function domainMatches(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}

function storeCookies(jar: Map<string, Cookie>, setCookies: string[], requestHost: string): void {
  for (const line of setCookies) {
    const [pair, ...attributes] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    let domain = requestHost.toLowerCase();
    for (const attribute of attributes) {
      const [key, val] = attribute.split('=');
      if (key.trim().toLowerCase() === 'domain' && val && val.trim()) {
        domain = normaliseDomain(val.trim());
      }
    }
    // An expired cookie is a deletion.
    const maxAge = attributes.find(a => a.trim().toLowerCase().startsWith('max-age='));
    if (maxAge && Number(maxAge.split('=')[1]) <= 0) {
      jar.delete(`${name}@${domain}`);
      continue;
    }
    jar.set(`${name}@${domain}`, { name, value, domain });
  }
}

function cookieHeader(jar: Map<string, Cookie>, hostname: string): string {
  return [...jar.values()]
    .filter(c => domainMatches(hostname, c.domain))
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

export async function fetchFeedXml(url: string, timeoutMs: number = 15000): Promise<string> {
  const jar = new Map<string, Cookie>();
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = new URL(current);
    const cookies = cookieHeader(jar, target.hostname);
    const res = await fetch(current, {
      redirect: 'manual',
      timeout: timeoutMs,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: ACCEPT,
        ...(cookies ? { Cookie: cookies } : {}),
      },
    });

    const setCookies = res.headers.raw()['set-cookie'] || [];
    storeCookies(jar, setCookies, target.hostname);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.text().catch(() => '');
      if (!location) throw new Error(`Status code ${res.status} without a Location header`);
      current = new URL(location, target).toString();
      continue;
    }
    if (!res.ok) {
      await res.text().catch(() => '');
      throw new Error(`Status code ${res.status}`);
    }
    return await res.text();
  }

  throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
}
