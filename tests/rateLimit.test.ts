/**
 * Rate-limit safety net tests: per-host 429 cooldown, playlist single-flight
 * coalescing, negative caching and stale-on-error serving.
 *
 * fetchUpstream is mocked at the module boundary — these tests exercise the
 * orchestration layers (rateLimit.ts, playlistService.ts), not HTTP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../src/server/fetchUpstream';

const fetchUpstreamMock = vi.hoisted(() => vi.fn());

vi.mock('../src/server/fetchUpstream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server/fetchUpstream')>();
  return {
    ...actual,
    fetchUpstream: (...args: unknown[]) => fetchUpstreamMock(...args),
  };
});

import { clearCooldowns, cooldownRemainingMs, isCoolingDown, register429 } from '../src/server/rateLimit';
import { clearPlaylistCache, fetchAndRewritePlaylist } from '../src/server/playlistService';
import { resetConfigForTests } from '../src/server/config';

const GOOD_LIVE = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg1.ts\n';
const ORIGIN = 'http://localhost:3000';

function bodyFrom(text: string): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield new TextEncoder().encode(text);
  })();
}

function okResponse(text: string, finalUrl = 'https://upstream.example/live.m3u8') {
  return {
    status: 200,
    headers: { 'content-type': 'application/vnd.apple.mpegurl' } as Record<string, string>,
    body: bodyFrom(text),
    finalUrl,
  };
}

function setEnv(env: Record<string, string>): void {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  resetConfigForTests();
}

describe('rateLimit registry', () => {
  beforeEach(() => {
    clearCooldowns();
    setEnv({ RATE_LIMIT_COOLDOWN_MS: '5000' });
  });

  it('puts a host into cooldown and reports remaining time', () => {
    register429('cdn.example.com:443');
    expect(isCoolingDown('cdn.example.com')).toBe(true);
    expect(isCoolingDown('cdn.example.com:443')).toBe(true);
    const remaining = cooldownRemainingMs('cdn.example.com');
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(5000);
  });

  it('honors Retry-After within the [1s, 60s] clamp', () => {
    register429('a.example', '30');
    expect(cooldownRemainingMs('a.example')).toBeGreaterThan(25_000);
    expect(cooldownRemainingMs('a.example')).toBeLessThanOrEqual(30_000);

    register429('b.example', '0'); // clamped up to 1s
    expect(cooldownRemainingMs('b.example')).toBeLessThanOrEqual(1000);
    expect(cooldownRemainingMs('b.example')).toBeGreaterThan(0);

    register429('c.example', '120'); // clamped down to 60s
    expect(cooldownRemainingMs('c.example')).toBeLessThanOrEqual(60_000);
    expect(cooldownRemainingMs('c.example')).toBeGreaterThan(55_000);
  });

  it('expires after the cooldown window', () => {
    vi.useFakeTimers();
    try {
      register429('d.example');
      vi.advanceTimersByTime(5100);
      expect(isCoolingDown('d.example')).toBe(false);
      expect(cooldownRemainingMs('d.example')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes default ports so both host spellings share the cooldown', () => {
    register429('upstream.example:80');
    expect(isCoolingDown('upstream.example')).toBe(true);
  });
});

describe('playlistService rate-limit safety', () => {
  beforeEach(() => {
    clearPlaylistCache();
    clearCooldowns();
    fetchUpstreamMock.mockReset();
    setEnv({ CACHE_TTL_PLAYLIST_MS: '0', CACHE_TTL_NEGATIVE_MS: '0', STALE_PLAYLIST_GRACE_MS: '0' });
  });

  afterEach(() => {
    setEnv({ CACHE_TTL_PLAYLIST_MS: '0', CACHE_TTL_NEGATIVE_MS: '0', STALE_PLAYLIST_GRACE_MS: '0' });
  });

  it('single-flights concurrent fetches: N viewers, 1 upstream request', async () => {
    let release!: (v: unknown) => void;
    fetchUpstreamMock.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve; }),
    );

    const p1 = fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });
    const p2 = fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });
    const p3 = fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });

    // Let microtasks drain — the second/third callers must have joined the
    // in-flight promise, not started their own fetch.
    await new Promise((r) => setTimeout(r, 10));
    release(okResponse(GOOD_LIVE));

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);
    expect(r1.ok).toBe(true);
    expect(r2.text).toBe(r1.text);
    expect(r3.text).toBe(r1.text);
  });

  it('negative-caches failures so an outage produces one upstream hit per window', async () => {
    setEnv({ CACHE_TTL_NEGATIVE_MS: '5000', CACHE_TTL_PLAYLIST_MS: '0' });
    fetchUpstreamMock.mockResolvedValue(okResponse('{"error":"offline"}', 'https://upstream.example/x'));

    const r1 = await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });
    const r2 = await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });

    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(r2).toBe(r1); // same cached object — no upstream re-hit
  });

  it('serves the last good playlist while upstream is rate limiting (429)', async () => {
    setEnv({ CACHE_TTL_PLAYLIST_MS: '30', STALE_PLAYLIST_GRACE_MS: '10000' });

    fetchUpstreamMock.mockResolvedValueOnce(okResponse(GOOD_LIVE));
    const good = await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });
    expect(good.ok).toBe(true);

    // TTL expiry + upstream now 429s (as fetchUpstream does during cooldown)
    await new Promise((r) => setTimeout(r, 40));
    fetchUpstreamMock.mockRejectedValueOnce(new UpstreamError('upstream rate limited', 429));
    const stale = await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });

    expect(stale.ok).toBe(true);
    expect(stale.stale).toBe(true);
    expect(stale.text).toBe(good.text);
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(2);
  });

  it('does NOT mask 403/404 with stale data (resolver retry must see them)', async () => {
    setEnv({ CACHE_TTL_PLAYLIST_MS: '30', STALE_PLAYLIST_GRACE_MS: '10000' });
    fetchUpstreamMock.mockResolvedValueOnce(okResponse(GOOD_LIVE));
    await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });

    await new Promise((r) => setTimeout(r, 40));
    fetchUpstreamMock.mockRejectedValueOnce(new UpstreamError('upstream status 403', 403));
    const r = await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });

    expect(r.ok).toBe(false);
    expect(r.stale).toBeUndefined();
    expect(r.upstreamStatus).toBe(403);
  });

  it('stops serving stale once the grace window lapses', async () => {
    setEnv({ CACHE_TTL_PLAYLIST_MS: '10', STALE_PLAYLIST_GRACE_MS: '20' });
    fetchUpstreamMock.mockResolvedValueOnce(okResponse(GOOD_LIVE));
    await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });

    await new Promise((r) => setTimeout(r, 25)); // past TTL
    fetchUpstreamMock.mockRejectedValueOnce(new UpstreamError('upstream rate limited', 429));
    await new Promise((r) => setTimeout(r, 30)); // past grace
    fetchUpstreamMock.mockRejectedValueOnce(new UpstreamError('upstream rate limited', 429));

    const r = await fetchAndRewritePlaylist('https://upstream.example/live.m3u8', { origin: ORIGIN });
    expect(r.ok).toBe(false);
    expect(r.stale).toBeUndefined();
    expect(r.upstreamStatus).toBe(429);
  });
});
