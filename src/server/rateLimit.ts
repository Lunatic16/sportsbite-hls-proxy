/**
 * Per-host 429 cooldown registry.
 *
 * When an upstream answers HTTP 429 the whole proxy backs off that HOST for a
 * cooldown window (Retry-After when the upstream sends one, otherwise
 * RATE_LIMIT_COOLDOWN_MS). While a host is cooling down, fetchUpstream()
 * fails fast with UpstreamError(429) instead of sending more requests —
 * retrying into a rate limit only extends it, and one viewer's re-poll must
 * not turn into N upstream hits.
 *
 * The registry is memoized on globalThis so every Next.js route bundle shares
 * one instance (same pattern as the caches and the undici agent).
 */
import { loadConfig } from './config';

interface GlobalState {
  __iptv429Cooldown?: Map<string, number>;
}

const g = globalThis as unknown as GlobalState;

function map(): Map<string, number> {
  if (!g.__iptv429Cooldown) g.__iptv429Cooldown = new Map();
  return g.__iptv429Cooldown;
}

/** Normalize "www.example.com:443" → "www.example.com" so default ports share state. */
function normalizeHost(host: string): string {
  return host.replace(/:\d+$/, '').toLowerCase();
}

function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // HTTP-date form is rare on CDNs; support the seconds form only.
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds * 1000;
}

/**
 * Register a 429 against `host`. `retryAfterHeader` is the raw Retry-After
 * response header (seconds form) when present.
 */
export function register429(host: string, retryAfterHeader?: string): void {
  const { rateLimitCooldownMs } = loadConfig();
  const retryAfter = parseRetryAfter(retryAfterHeader);
  // Honor a shorter-than-default Retry-After too, but never wait less than
  // 1s (some CDNs send "0") and never more than 60s (a stale header must not
  // take the channel offline for a minute).
  const ttl = Math.min(Math.max(retryAfter ?? rateLimitCooldownMs, 1000), 60_000);
  map().set(normalizeHost(host), Date.now() + ttl);
}

/** True while the host is inside a 429 cooldown window. */
export function isCoolingDown(host: string): boolean {
  const key = normalizeHost(host);
  const until = map().get(key);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    map().delete(key);
    return false;
  }
  return true;
}

/** Milliseconds left in the host's cooldown window (0 = not cooling down). */
export function cooldownRemainingMs(host: string): number {
  const key = normalizeHost(host);
  const until = map().get(key);
  if (until === undefined) return 0;
  const remaining = until - Date.now();
  if (remaining <= 0) {
    map().delete(key);
    return 0;
  }
  return remaining;
}

/** Test/diagnostic helper: clear all cooldowns. */
export function clearCooldowns(): void {
  map().clear();
}
