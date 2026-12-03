/**
 * Resolver registry + lazy resolution cache.
 *
 * - Resolving happens lazily on first request, never at startup.
 * - Resolved URLs are cached until expiresAt (or RESOLVE_TTL_MS default).
 * - Stream routes call resolveAndFetch(): on upstream 403/404/410 they force
 *   a re-resolve and retry the fetch once.
 *
 * The registry and cache live on globalThis so every Next.js route bundle
 * shares one instance.
 */
import { loadConfig } from '../config';
import type { Channel, ResolvedStream } from '../channels/types';
import { ResolverError } from '../channels/types';
import { getLogger } from '../logger';
import { staticResolver } from './static';
import { m3uSourceResolver } from './m3uSource';
import { sportsbiteResolver } from './sportsbite';
import { matchoraResolver } from './matchora';
import { shoewikiResolver } from './shoewiki';
import { daddyResolver } from './daddy';
import type { Resolver } from './types';

interface CacheEntry {
  resolved: ResolvedStream;
  expiresAt: number;
}

interface GlobalState {
  __iptvResolverRegistry?: Map<string, Resolver>;
  __iptvResolutionCache?: Map<string, CacheEntry>;
  /** In-flight resolutions per channel — single-flight for re-resolve storms. */
  __iptvResolutionInflight?: Map<string, Promise<ResolvedStream>>;
}

const g = globalThis as unknown as GlobalState;

function registry(): Map<string, Resolver> {
  if (!g.__iptvResolverRegistry) {
    g.__iptvResolverRegistry = new Map<string, Resolver>([
      ['static', staticResolver],
      ['m3u-source', m3uSourceResolver],
      ['sportsbite', sportsbiteResolver],
      ['matchora', matchoraResolver],
      ['shoewiki', shoewikiResolver],
      ['daddy', daddyResolver],
    ]);
  }
  return g.__iptvResolverRegistry;
}

function cache(): Map<string, CacheEntry> {
  if (!g.__iptvResolutionCache) g.__iptvResolutionCache = new Map();
  return g.__iptvResolutionCache;
}

function resolutionInflight(): Map<string, Promise<ResolvedStream>> {
  if (!g.__iptvResolutionInflight) g.__iptvResolutionInflight = new Map();
  return g.__iptvResolutionInflight;
}

/** Register your own resolver implementation at startup. */
export function registerResolver(name: string, resolver: Resolver): void {
  registry().set(name, resolver);
}

/**
 * Resolver kinds whose upstream manifest host rejects non-browser TLS
 * clients (JA3 fingerprinting — a Node/undici fetch 404s even with
 * byte-identical browser headers, while CORS on the upstream is open).
 * These channels are served in CLIENT-DIRECT mode: the /stream route 302s
 * the player to the resolved upstream URL and the viewer's browser fetches
 * manifest + segments straight from the upstream.
 */
export const CLIENT_DIRECT_RESOLVERS: ReadonlySet<string> = new Set(['shoewiki', 'daddy']);

/** The resolver kind that will handle a channel (mirrors doResolveChannel). */
export function resolverKindFor(channel: { resolver: string; options?: Record<string, unknown> }): string {
  return channel.resolver === 'custom'
    ? String(channel.options?.['custom'] ?? '')
    : channel.resolver;
}

export function invalidateResolution(channelId: string): void {
  cache().delete(channelId.toLowerCase());
}

export function clearResolutionCache(): void {
  cache().clear();
  resolutionInflight().clear();
}

export function resolutionCacheStats(): { entries: number } {
  return { entries: cache().size };
}

export async function resolveChannel(channel: Channel): Promise<ResolvedStream> {
  const key = channel.id.toLowerCase();
  const cfg = loadConfig();

  const cached = cache().get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.resolved;
  }

  // Single-flight: when a URL goes stale, resolveAndFetch() invalidates and
  // re-resolves — without coalescing, N concurrent viewers would each drive
  // the resolver chain (matchora = embed page + API call + renewal) against
  // the upstream at the same moment.
  const existing = resolutionInflight().get(key);
  if (existing) return existing;

  const p = doResolveChannel(channel, key, cfg).finally(() => resolutionInflight().delete(key));
  resolutionInflight().set(key, p);
  return p;
}

async function doResolveChannel(
  channel: Channel,
  key: string,
  cfg: ReturnType<typeof loadConfig>,
): Promise<ResolvedStream> {
  const resolverKind =
    channel.resolver === 'custom'
      ? String(channel.options?.['custom'] ?? '')
      : channel.resolver;
  const resolver = registry().get(resolverKind);
  if (!resolver) {
    throw new ResolverError(
      channel.resolver === 'custom'
        ? `custom resolver "${resolverKind}" is not registered (options.custom)`
        : `unknown resolver "${channel.resolver}"`,
      false,
    );
  }

  const resolved = await withTimeout(
    resolver.resolve(channel),
    cfg.resolveTimeoutMs,
    `resolver "${resolverKind}" timed out for "${channel.id}"`,
  );

  const ttl = resolved.expiresAt ?? Date.now() + cfg.resolveTtlMs;
  cache().set(key, { resolved, expiresAt: ttl });
  return resolved;
}

async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ResolverError(message, true)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Unwraps the resolution layer so routes only see fetch results. */
export type UpstreamStatus = number;

/**
 * Resolve + fetch with the documented retry contract: if the upstream answers
 * 403/404/410 (usually an expired token), invalidate the cached URL, resolve
 * again and retry the fetch exactly once.
 */
export async function resolveAndFetch(
  channel: Channel,
  fetchFn: (resolved: ResolvedStream) => Promise<{ status: UpstreamStatus;[k: string]: unknown }>,
  opts: { forceRefresh?: boolean } = {},
): Promise<{ resolved: ResolvedStream; result: { status: UpstreamStatus;[k: string]: unknown }; retried: boolean }> {
  let resolved = await resolveChannel(channel);
  let result = await fetchFn(resolved);
  let retried = false;

  if (opts.forceRefresh) {
    invalidateResolution(channel.id);
    resolved = await resolveChannel(channel);
    result = await fetchFn(resolved);
    retried = true;
  } else if ([403, 404, 410].includes(result.status)) {
    getLogger().debug(
      { channelId: channel.id, status: result.status },
      'upstream rejected resolved URL — re-resolving',
    );
    invalidateResolution(channel.id);
    resolved = await resolveChannel(channel);
    result = await fetchFn(resolved);
    retried = true;
  }

  return { resolved, result, retried };
}
