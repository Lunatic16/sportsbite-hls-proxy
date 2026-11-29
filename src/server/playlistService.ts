/**
 * Shared playlist pipeline used by every entry point (/stream/:id, /live/:id
 * and /proxy/playlist): fetch upstream (cached 3s for live, 60s for VOD and
 * master playlists), classify errors (JSON bodies, non-2xx), rewrite URIs to
 * signed proxy URLs.
 *
 * Rate-limit safety (the proxy is a single IP from the upstream's view, so
 * request amplification here is what gets it 429'd):
 *  - Single-flight: concurrent misses on the same playlist share ONE upstream
 *    fetch (N viewers re-polling at the same moment → 1 request).
 *  - Negative caching: failed fetches are cached briefly, so an upstream
 *    outage produces one upstream hit per window instead of one per viewer
 *    poll.
 *  - Stale-on-error: on 429 / 5xx / network failure the last good playlist is
 *    served (within STALE_PLAYLIST_GRACE_MS) so players ride out the hiccup
 *    while the per-host cooldown (see rateLimit.ts) blocks new requests.
 *
 * The cache is memoized on globalThis so all route bundles share it.
 */
import { loadConfig } from './config';
import { rewritePlaylist, isVodPlaylist, isMasterPlaylist } from './parser';
import { mimeForPlaylist } from './mime';
import {
  fetchUpstream,
  readBodyWithCap,
  UpstreamError,
  type UpstreamHeaders,
} from './fetchUpstream';
import { lookupHeaders, registerHeaders } from './headerRegistry';
import { TtlLruCache } from './cache';
import { getLogger, shortUpstream } from './logger';

export interface PlaylistFetchResult {
  ok: boolean;
  status: number;
  /** Rewritten playlist text (ok) or a sanitized error message (!ok). */
  text?: string;
  contentType?: string;
  isVod?: boolean;
  isMaster?: boolean;
  upstreamStatus?: number;
  error?: string;
  /** True when served from the last-good copy after an upstream failure. */
  stale?: boolean;
}

interface CacheEntry {
  result: PlaylistFetchResult;
}

interface GlobalState {
  __iptvPlaylistCache?: TtlLruCache<CacheEntry>;
  /** In-flight upstream fetches, keyed like the cache (single-flight). */
  __iptvPlaylistInflight?: Map<string, Promise<PlaylistFetchResult>>;
  /** Last good result per key — served on failure within the grace window. */
  __iptvPlaylistLastGood?: Map<string, { result: PlaylistFetchResult; fetchedAt: number }>;
}

const g = globalThis as unknown as GlobalState;

function cache(): TtlLruCache<CacheEntry> {
  if (!g.__iptvPlaylistCache) {
    g.__iptvPlaylistCache = new TtlLruCache<CacheEntry>(loadConfig().playlistCacheMax, 60_000);
  }
  return g.__iptvPlaylistCache;
}

function inflight(): Map<string, Promise<PlaylistFetchResult>> {
  if (!g.__iptvPlaylistInflight) g.__iptvPlaylistInflight = new Map();
  return g.__iptvPlaylistInflight;
}

function lastGood(): Map<string, { result: PlaylistFetchResult; fetchedAt: number }> {
  if (!g.__iptvPlaylistLastGood) g.__iptvPlaylistLastGood = new Map();
  return g.__iptvPlaylistLastGood;
}

export function playlistCacheKey(url: string, headersId: string): string {
  return `${headersId}|${url}`;
}

export function clearPlaylistCache(): void {
  cache().clear();
  inflight().clear();
  lastGood().clear();
}

export function playlistCacheStats(): { entries: number; max: number } {
  const c = cache();
  return { entries: c.size, max: loadConfig().playlistCacheMax };
}

export interface FetchPlaylistOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Origin used to mint proxy URLs (from the client request). */
  origin: string;
}

export async function fetchAndRewritePlaylist(
  url: string,
  options: FetchPlaylistOptions,
): Promise<PlaylistFetchResult> {
  const cfg = loadConfig();
  const headersId = registerHeaders(options.headers);
  const key = playlistCacheKey(url, headersId);

  const cached = cache().get(key);
  if (cached) return cached.result;

  // Single-flight: N concurrent viewers hitting an expired cache share ONE
  // upstream fetch. Without this, every cache expiry multiplies the upstream
  // request rate by the viewer count.
  let p = inflight().get(key);
  if (!p) {
    p = fetchPlaylistUncached(url, options, headersId, cfg.upstreamMaxBodyMb * 1024 * 1024)
      .finally(() => inflight().delete(key));
    inflight().set(key, p);
  }
  const result = await p;

  if (result.ok) {
    // Master playlists (and VOD) barely ever change — cache them for the VOD
    // TTL instead of the live TTL. Media playlists keep the short live TTL:
    // segment tokens rotate server-side and are re-issued on each refetch.
    const ttl = result.isVod || result.isMaster ? cfg.cacheTtlVodMs : cfg.cacheTtlPlaylistMs;
    cache().set(key, { result }, ttl);
    lastGood().set(key, { result, fetchedAt: Date.now() });
    return result;
  }

  // Failure path: prefer the last good copy so players keep playing through
  // upstream 429s / 5xx / network blips instead of erroring out. Only for
  // transient upstream trouble — 403/404/410 mean an expired/dead URL, which
  // the resolver retry must see, not a stale mask.
  const transient = result.upstreamStatus === 429 || (result.upstreamStatus !== undefined && result.upstreamStatus >= 500);
  const lg = lastGood().get(key);
  if (transient && lg && Date.now() - lg.fetchedAt < cfg.stalePlaylistGraceMs) {
    getLogger().info(
      { upstream: shortUpstream(url), upstreamStatus: result.upstreamStatus, ageMs: Date.now() - lg.fetchedAt },
      'serving stale playlist after upstream failure',
    );
    return { ...lg.result, stale: true };
  }

  // Negative cache: an upstream outage must produce ONE upstream hit per
  // window, not one per viewer poll.
  if (cfg.cacheTtlNegativeMs > 0) {
    cache().set(key, { result }, cfg.cacheTtlNegativeMs);
  }
  return result;
}

async function fetchPlaylistUncached(
  url: string,
  options: FetchPlaylistOptions,
  headersId: string,
  maxBodyBytes: number,
): Promise<PlaylistFetchResult> {
  const log = getLogger();
  const upstreamHeaders: UpstreamHeaders | undefined = options.headers
    ? (lookupHeaders(headersId) as UpstreamHeaders)
    : undefined;

  try {
    const res = await fetchUpstream(url, {
      headers: upstreamHeaders,
      signal: options.signal,
    });

    if (res.status !== 200) {
      // Read a small slice so upstream JSON errors (e.g. {"error":"not found",
      // "status":"offline"} from sportsbite.org) surface as actionable text.
      let errDetail: string | undefined;
      try {
        const errBody = await readBodyWithCap(res.body, 16 * 1024, options.signal);
        errDetail = tryJsonError(errBody.toString('utf8'), res.headers['content-type'] ?? '');
        if (!errDetail && res.status === 404 && /^\s*warming\s*$/i.test(errBody.toString('utf8'))) {
          errDetail = 'upstream edge is warming up this channel — retry shortly';
        }
      } catch {
        await res.body.dump().catch(() => {});
      }
      const detail = errDetail ? ` (${errDetail})` : '';
      return {
        ok: false,
        status: 502,
        upstreamStatus: res.status,
        error: `upstream playlist returned HTTP ${res.status}${detail}`,
      };
    }

    const upstreamCt = res.headers['content-type'] ?? '';
    const body = await readBodyWithCap(res.body, maxBodyBytes, options.signal);
    const text = body.toString('utf8').replace(/^\uFEFF/, '');

    // Some upstreams answer 200 with a JSON error object. Detect and surface
    // a clean message.
    if (!text.includes('#EXTM3U')) {
      const jsonErr = tryJsonError(text, upstreamCt);
      return {
        ok: false,
        status: 502,
        upstreamStatus: res.status,
        error: jsonErr ?? 'upstream did not return an M3U8 playlist',
      };
    }

    const isVod = isVodPlaylist(text);
    const rewritten = rewritePlaylist(text, res.finalUrl, options.headers, options.origin);

    log.debug(
      { upstream: shortUpstream(res.finalUrl), vod: isVod, master: isMasterPlaylist(text) },
      'playlist fetched + rewritten',
    );

    return {
      ok: true,
      status: 200,
      text: rewritten,
      contentType: mimeForPlaylist(),
      isVod,
      isMaster: isMasterPlaylist(text),
      upstreamStatus: 200,
    };
  } catch (err) {
    if (err instanceof UpstreamError) {
      return {
        ok: false,
        status: 502,
        upstreamStatus: err.status,
        error: `upstream playlist failed: ${err.message}`,
      };
    }
    if ((err as Error).name === 'AbortError') throw err; // client went away
    return { ok: false, status: 502, error: `playlist fetch error: ${(err as Error).message}` };
  }
}

function tryJsonError(text: string, contentType: string): string | undefined {
  const trimmed = text.trim();
  const looksJson = contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');
  if (!looksJson) return undefined;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const msg = obj['error'] ?? obj['message'] ?? obj['detail'];
    if (typeof msg === 'string' && msg.length > 0) {
      return `upstream error: ${msg.slice(0, 200)}`;
    }
    return 'upstream returned a JSON error';
  } catch {
    return undefined;
  }
}

/** Cache-Control header for a playlist response. */
export function cacheControlFor(isVod: boolean | undefined): string {
  return isVod ? 'public, max-age=30' : 'no-store, must-revalidate';
}
