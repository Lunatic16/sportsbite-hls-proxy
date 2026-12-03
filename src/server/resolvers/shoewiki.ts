/**
 * Shoewiki resolver — streams behind sportsbite.org's `tim-` source family.
 *
 * Research notes (verified live 2026-12-03 against shoewiki.click + the
 * tims stream edge, including a byte-exact reproduction of the signing
 * handshake against a capture from the real web player):
 *
 *  - The catalog lists `tim-<slug>` channels whose embed URL is a tiny player
 *    shell on https://shoewiki.click/<random-slug>-<digits>. The shell embeds
 *    a per-page token in `<meta name="tk" content="<32 hex>">` and a base64
 *    channel config in `location.hash` (#k=...).
 *  - The player requests `https://tims-001.servehttp.com/p/<tk>` (one-time:
 *    each tk is consumable exactly once; a reused tk answers 404) and gets a
 *    ~132-byte binary blob back.
 *  - The blob decrypts to the signed manifest URL with a tiny per-byte XOR
 *    stream (decoded from the player bundle):
 *
 *        k0 = payload[0]
 *        for i in 1..len-1:
 *          plain[i-1] = (payload[i] ^ tk.charCodeAt((i-1) % tk.length))
 *                     ^ ((k0 + i - 1) & 0xff)
 *
 *    The plaintext is the full manifest URL, e.g.
 *    `https://tims-001.servehttp.com/main/secure/<64 hex>/<unix-ts>/<slug>.m3u8`.
 *  - The manifest host enforces a BROWSER TLS fingerprint: Chrome passes,
 *    Node/undici/curl get 404 "Not Found" regardless of headers (verified:
 *    a browser-issued URL fetched with byte-identical headers from Node
 *    still 404s). CORS on the manifest host is wide open, so the proxy
 *    serves these channels in CLIENT-DIRECT mode — the /stream route 302s
 *    the player to the signed URL and the user's browser fetches manifest
 *    and segments straight from the upstream.
 *  - The mirror host `tims-001` comes from the embed config ("m":1 for every
 *    sampled channel); all tim-* channels share it.
 */
import type { Channel, ResolvedStream } from '../channels/types';
import { ResolverError } from '../channels/types';
import type { Resolver } from './types';
import { loadConfig } from '../config';
import { fetchUpstream, readBodyWithCap } from '../fetchUpstream';

/** The stream edge that answers /p/<tk> and serves the signed manifests. */
export const TIMS_HOST = 'https://tims-001.servehttp.com';

/** The web player's UA works everywhere in this chain; use it verbatim. */
export const SHOEWIKI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function shoewikiEmbedUrl(channel: Channel): string {
  const fromOptions = channel.options?.['embedUrl'];
  if (typeof fromOptions === 'string' && /^https?:\/\//i.test(fromOptions)) return fromOptions;
  const fromSource = channel.options?.['sourceUrl'];
  if (typeof fromSource === 'string' && /^https?:\/\//i.test(fromSource)) return fromSource;
  throw new ResolverError(
    `channel "${channel.id}" has no shoewiki embed URL — re-import from the sportsbite catalog to populate options.embedUrl`,
    false,
  );
}

/** Byte-exact port of the player bundle's payload decryption (see header). */
export function decodeTimPayload(payload: Buffer, tk: string): string {
  if (payload.length < 8) {
    throw new ResolverError('shoewiki /p/ payload is too short', true);
  }
  const k0 = payload[0]!;
  const out = Buffer.allocUnsafe(payload.length - 1);
  for (let i = 1; i < payload.length; i++) {
    out[i - 1] =
      (payload[i]! ^ tk.charCodeAt((i - 1) % tk.length)) ^ ((k0 + i - 1) & 0xff);
  }
  return out.toString('utf8');
}

export function parseShoewikiTk(html: string): string {
  const m = html.match(/name="tk"\s+content="([0-9a-f]{16,64})"/) ?? html.match(/content="([0-9a-f]{16,64})"\s+name="tk"/);
  if (!m) {
    throw new ResolverError(
      'shoewiki embed page did not carry a tk token (channel offline or upstream layout changed?)',
      true,
    );
  }
  return m[1]!;
}

/** The signed URL is time-scoped; refresh well before it lapses. */
const RESOLVE_TTL_MS = 5 * 60 * 1000;

export const shoewikiResolver: Resolver = {
  name: 'shoewiki',

  async resolve(channel: Channel): Promise<ResolvedStream> {
    const cfg = loadConfig();
    // Explicit overrides win (e.g. channels.json sets options.url).
    const override = channel.options?.['url'];
    if (typeof override === 'string' && override) {
      return {
        url: override,
        headers: { 'user-agent': channel.headers?.['user-agent'] ?? SHOEWIKI_UA },
        expiresAt: Date.now() + RESOLVE_TTL_MS,
      };
    }

    const embedUrl = shoewikiEmbedUrl(channel);
    const timeout = Math.min(cfg.resolveTimeoutMs, 10_000);

    const pageRes = await fetchUpstream(embedUrl, {
      headers: { 'user-agent': SHOEWIKI_UA },
      timeoutMs: timeout,
    });
    if (pageRes.status !== 200) {
      await pageRes.body.dump().catch(() => {});
      throw new ResolverError(`shoewiki embed page returned HTTP ${pageRes.status}`, true);
    }
    const html = (await readBodyWithCap(pageRes.body, 256 * 1024)).toString('utf8');
    const tk = parseShoewikiTk(html);

    const payloadRes = await fetchUpstream(`${TIMS_HOST}/p/${encodeURIComponent(tk)}`, {
      headers: { 'user-agent': SHOEWIKI_UA },
      timeoutMs: timeout,
    });
    if (payloadRes.status !== 200) {
      await payloadRes.body.dump().catch(() => {});
      throw new ResolverError(
        `shoewiki token exchange returned HTTP ${payloadRes.status} (tk may be consumed — retry)`,
        true,
      );
    }
    const payload = await readBodyWithCap(payloadRes.body, 64 * 1024);
    const manifestUrl = decodeTimPayload(payload, tk);
    if (!/^https:\/\/[a-z0-9.-]+\/main\/secure\/[0-9a-f]{32,64}\/\d{10}\/[^"'\s]+\.m3u8/i.test(manifestUrl)) {
      throw new ResolverError('shoewiki token exchange returned an unexpected payload (upstream layout changed?)', true);
    }

    return {
      url: manifestUrl,
      headers: { 'user-agent': SHOEWIKI_UA },
      expiresAt: Date.now() + RESOLVE_TTL_MS,
    };
  },
};
