/**
 * Import: convert a source playlist into the internal channels.json.
 *
 * Supported inputs (auto-detected by content):
 *  - Sportsbite catalog JSON (https://sportsbite.org/channels)
 *    → one resolver channel per catalog entry:
 *        mc-<digits>  → matchora resolver  (matchora.st embed chain, proxied)
 *        tim-<slug>   → shoewiki resolver  (client-direct — see resolvers/shoewiki)
 *        dl-<digits>  → daddy resolver     (client-direct — see resolvers/daddy)
 *        247-/tsc-/mtc- → sportsbite resolver (legacy families, upstream dead)
 *        xm-<digits>  → matchora resolver  (legacy)
 *  - M3U / M3U8 playlists (file path or http(s) URL)
 *    → static channels by default; --as-m3u-source keeps the file and creates
 *      m3u-source channels that re-lookup their URL at play time
 *  - Generic JSON array of channel objects
 *
 * DEAD SOURCE FAMILIES: `t247-` and `cv-` upstreams died in November 2026
 * (404/410), and the 2026-12-03 catalog swap killed `247-`/`tsc-`/`mtc-` too
 * (all answer 410 "This channel link has moved"). Dead families are skipped
 * at import unless ALLOW_DEAD_SOURCES=true — importing channels that can
 * never play is how the UI ends up looking broken.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config';
import { store, slugify } from './store';
import type { Channel } from './types';
import { deriveSportsbiteStreamUrl } from '../resolvers/sportsbite';
import { parseM3uEntries } from '../resolvers/m3uSource';
import { getLogger } from '../logger';

interface SportsbiteCatalogChannel {
  id?: string;
  name?: string;
  category?: string;
  country?: string;
  logo_url?: string;
  image?: string;
  source?: string;
  status?: string;
  browser_playable?: boolean;
  format?: string;
  iframe_url?: string;
  embed_url?: string;
  manifest_url?: string;
}

interface ImportOptions {
  replace?: boolean;
  asM3uSource?: boolean;
  defaultGroup?: string;
}

/** Which custom resolver handles a catalog/M3U id prefix. */
export function resolverForSportsbiteId(id: string): 'sportsbite' | 'matchora' | 'shoewiki' | 'daddy' {
  if (/^(mc|xm)-\d+/i.test(id)) return 'matchora';
  if (/^tim-[a-z0-9_-]+$/i.test(id)) return 'shoewiki';
  if (/^dl-\d+$/i.test(id)) return 'daddy';
  return 'sportsbite';
}

/** Id prefixes whose upstream endpoints are dead (404/410). t247-/cv- died
 * in 2026-11; the 2026-12-03 catalog swap retired 247-/tsc-/mtc- as well. */
export const DEAD_ID_PREFIXES = ['t247-', 'cv-', '247-', 'tsc-', 'mtc-'] as const;

/** True when the id belongs to a dead upstream family (and not re-enabled). */
export function isDeadSourceId(id: string | undefined): boolean {
  if (!id) return false;
  if (loadConfig().allowDeadSources) return false;
  const lower = id.toLowerCase();
  return DEAD_ID_PREFIXES.some((p) => lower.startsWith(p));
}

/** Sanitize a channel name/attr: strip control chars + quotes. */
export function sanitizeText(value: string | undefined, fallback = ''): string {
  if (!value) return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/["\\]/g, '').trim();
  return cleaned || fallback;
}

export function channelsFromSportsbiteCatalog(raw: string): Channel[] {
  const parsed = JSON.parse(raw) as { channels?: SportsbiteCatalogChannel[] } | SportsbiteCatalogChannel[];
  const list = Array.isArray(parsed) ? parsed : (parsed.channels ?? []);
  const out: Channel[] = [];
  for (const entry of list) {
    if (!entry.id || !entry.name) continue;
    if (isDeadSourceId(entry.id)) continue;
    if (entry.browser_playable === false) continue;
    if (entry.status && entry.status !== 'online') continue;
    const id = slugify(entry.id);
    const resolver = resolverForSportsbiteId(entry.id);

    // Validate per family so malformed entries fail at import, not play time.
    if (resolver === 'matchora') {
      if (!/^(mc|xm)-\d+$/i.test(entry.id)) continue;
    } else if (resolver === 'shoewiki' || resolver === 'daddy') {
      // Both families resolve through their catalog embed URL.
      const embed = entry.iframe_url ?? entry.embed_url;
      if (!embed || !/^https?:\/\//i.test(embed)) continue;
    } else {
      try {
        // Unknown prefixes would only fail at play time — verify at import.
        deriveSportsbiteStreamUrl(entry.id);
      } catch {
        continue;
      }
    }

    const embedUrl = entry.iframe_url ?? entry.embed_url;
    out.push({
      id,
      name: sanitizeText(entry.name, id),
      group: sanitizeText(entry.category, 'General'),
      logo: entry.logo_url ?? entry.image,
      tvgId: entry.id,
      resolver: 'custom',
      options: {
        custom: resolver,
        sourceId: entry.id,
        ...(embedUrl ? { embedUrl } : {}),
      },
    });
  }
  return out;
}

export function channelsFromM3u(
  raw: string,
  opts: ImportOptions & { sourcePath?: string } = {},
): Channel[] {
  const entries = parseM3uEntries(raw);
  const out: Channel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const name = sanitizeText(entry.name || entry.attrs['tvg-name'], '');
    if (!name) continue;
    let id = slugify(entry.attrs['tvg-id'] || name);
    while (seen.has(id)) id = id + '-' + (seen.size + 1);
    seen.add(id);

    const url = entry.url;
    const isSportsbite = /^https?:\/\/[^/]*sportsbite\.org\/(247|t247|cv|tsc|mtc)\//i.test(url)
      || /^https?:\/\/[^/]*sportsbite\.org\/(xm|mtc|tsc)-embed\/embed\//i.test(url);
    if (isSportsbite) {
      const m247 = url.match(/\/(247|t247|cv|tsc|mtc)\/([^/?#]+)/i);
      const mxm = url.match(/\/(xm|mtc|tsc)-embed\/embed\/([^/?#]+)/i);
      // Embed pages (xm/mtc/tsc) carry the catalog id in the last path
      // segment — rebuild `<family>-<id>` (xm- stays matchora, mtc-/tsc- map
      // to the direct /mtc//tsc/ manifests); 247-style direct URLs keep the
      // same /<family>/<id> shape the sportsbite resolver derives.
      const catId = mxm
        ? `${mxm[1].toLowerCase()}-${mxm[2]}`
        : m247
          ? `${m247[1].toLowerCase()}-${m247[2]}`
          : '';
      // Dead upstream families (t247-/cv-) are skipped at import by default.
      if (catId && isDeadSourceId(catId)) continue;
      if (!catId && isDeadSourceId(id)) continue;
      out.push({
        id,
        name,
        group: sanitizeText(entry.attrs['group-title'], opts.defaultGroup ?? 'General'),
        logo: entry.attrs['tvg-logo'] || undefined,
        tvgId: entry.attrs['tvg-id'] || id,
        resolver: 'custom',
        options: catId
          ? { custom: resolverForSportsbiteId(catId), sourceId: catId }
          : { custom: 'sportsbite' },
      });
      continue;
    }

    if (opts.asM3uSource && opts.sourcePath) {
      out.push({
        id,
        name,
        group: sanitizeText(entry.attrs['group-title'], opts.defaultGroup ?? 'General'),
        logo: entry.attrs['tvg-logo'] || undefined,
        tvgId: entry.attrs['tvg-id'] || id,
        resolver: 'm3u-source',
        options: {
          source: opts.sourcePath,
          match: { tvgId: entry.attrs['tvg-id'] || id, name },
        },
      });
      continue;
    }

    const tokenized = /[?&](token|sig|signature|expires?|auth)=/i.test(url);
    out.push({
      id,
      name,
      group: sanitizeText(entry.attrs['group-title'], opts.defaultGroup ?? 'General'),
      logo: entry.attrs['tvg-logo'] || undefined,
      tvgId: entry.attrs['tvg-id'] || id,
      resolver: 'static',
      url,
      headers: undefined,
      options: tokenized ? { ttlSeconds: 300 } : undefined,
    });
  }
  return out;
}

function looksLikeSportsbiteCatalog(raw: string): boolean {
  return raw.includes('"browser_playable"') || raw.includes('"channels"');
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0' },
  });
  if (!res.ok) throw new Error(`failed to fetch ${url}: HTTP ${res.status}`);
  return res.text();
}

export async function importChannels(input: string, opts: ImportOptions = {}): Promise<{
  added: number;
  updated: number;
  total: number;
  kind: string;
}> {
  loadConfig();
  const log = getLogger();
  store.ensureLoaded();

  let raw: string;
  let sourcePath: string | undefined;
  if (/^https?:\/\//i.test(input)) {
    raw = await fetchText(input);
  } else {
    raw = fs.readFileSync(input, 'utf8');
    sourcePath = input;
  }

  let channels: Channel[];
  let kind: string;
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (looksLikeSportsbiteCatalog(raw)) {
      channels = channelsFromSportsbiteCatalog(raw);
      kind = 'sportsbite-catalog';
    } else {
      const arr = JSON.parse(raw) as Channel[];
      channels = arr
        .filter((c) => c.id && c.name && c.resolver && !isDeadSourceId(c.id))
        .map((c) => ({ ...c, name: sanitizeText(c.name, c.id) }));
      kind = 'json';
    }
  } else if (trimmed.startsWith('#EXTM3U') || trimmed.includes('#EXTINF')) {
    if (opts.asM3uSource && sourcePath) {
      // Keep the source file next to channels.json so it survives restarts.
      const dataDir = loadConfig().dataDir;
      const dest = sourcePath === input ? path.join(dataDir, 'source.m3u') : undefined;
      if (dest && path.resolve(sourcePath) !== path.resolve(dest)) {
        fs.copyFileSync(sourcePath, dest);
        sourcePath = dest;
      }
    }
    channels = channelsFromM3u(raw, { ...opts, sourcePath });
    kind = 'm3u';
  } else {
    throw new Error('unrecognized input format (expected M3U, sportsbite catalog JSON, or channel JSON array)');
  }

  if (channels.length === 0) throw new Error('no usable channels found in input');
  const result = store.upsertMany(channels, opts.replace);
  log.info({ kind, ...result }, 'import complete');
  return { ...result, kind };
}
