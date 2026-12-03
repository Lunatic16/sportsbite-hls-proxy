/**
 * TheDaddy resolver — streams behind sportsbite.org's `dl-` source family.
 *
 * Research notes (verified live 2026-12-03):
 *
 *  - The catalog lists `dl-<digits>` channels whose embed URL is a page on
 *    https://thedaddy.li/stream/stream-<digits>.php. That page iframes the
 *    actual player: `<iframe id="thatframe" src="https://dembed.st/premiumtv/daddy.php?id=<digits>">`.
 *  - dembed.st refuses to render for top-level navigations ("This player only
 *    works when embedded") but answers a plain server-side GET as long as it
 *    carries a thedaddy.li Referer.
 *  - The player page exposes the manifest in plain text:
 *    `const SRC = "https://edge.<host>/premium<digits>/index.m3u8"`.
 *    No signing, no tokens — the URL is directly loadable by a real client.
 *    (During testing the edge answered 403 to this sandbox's network for
 *    every client including a real browser, which suggests IP/geo gating
 *    rather than client fingerprinting; on a residential deployment the
 *    browser fetch is expected to work, so these channels are served in
 *    CLIENT-DIRECT mode like the tim- family.)
 */
import type { Channel, ResolvedStream } from '../channels/types';
import { ResolverError } from '../channels/types';
import type { Resolver } from './types';
import { loadConfig } from '../config';
import { fetchUpstream, readBodyWithCap } from '../fetchUpstream';

export const THE_DADDY_REFERER = 'https://thedaddy.li/';
export const DEMBED_FALLBACK_HOST = 'https://dembed.st';

export const DADDY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function daddyEmbedUrl(channel: Channel): string {
  const fromOptions = channel.options?.['embedUrl'];
  if (typeof fromOptions === 'string' && /^https?:\/\//i.test(fromOptions)) return fromOptions;
  // dl-<digits> maps to the canonical thedaddy.li stream page.
  if (/^dl-\d+$/i.test(channel.id)) {
    return `https://thedaddy.li/stream/stream-${channel.id.slice(3)}.php`;
  }
  throw new ResolverError(
    `channel "${channel.id}" has no thedaddy embed URL and its id is not dl-<digits>`,
    false,
  );
}

/** Pull the player iframe out of the thedaddy.li stream page. */
export function parseDaddyIframe(html: string): string | null {
  const m =
    html.match(/<iframe[^>]*src="(https?:\/\/[^"]*(?:dembed|premiumtv)[^"]*)"[^>]*>/i) ??
    html.match(/<iframe[^>]*id="thatframe"[^>]*src="(https?:\/\/[^"]+)"[^>]*>/i);
  return m ? m[1]! : null;
}

/** Pull `const SRC = "..."` out of the dembed player page. */
export function parseDembedSrc(html: string): string | null {
  const m = html.match(/const\s+SRC\s*=\s*"(https?:\/\/[^"]+)"/) ?? html.match(/"(https?:\/\/[^"']*\/index\.m3u8[^"']*)"/);
  return m ? m[1]! : null;
}

/** The SRC rotates occasionally; refresh before it goes stale. */
const RESOLVE_TTL_MS = 4 * 60 * 1000;

export const daddyResolver: Resolver = {
  name: 'daddy',

  async resolve(channel: Channel): Promise<ResolvedStream> {
    const cfg = loadConfig();
    const override = channel.options?.['url'];
    if (typeof override === 'string' && override) {
      return {
        url: override,
        headers: { 'user-agent': channel.headers?.['user-agent'] ?? DADDY_UA },
        expiresAt: Date.now() + RESOLVE_TTL_MS,
      };
    }

    const embedUrl = daddyEmbedUrl(channel);
    const timeout = Math.min(cfg.resolveTimeoutMs, 10_000);

    const pageRes = await fetchUpstream(embedUrl, {
      headers: { 'user-agent': DADDY_UA },
      timeoutMs: timeout,
    });
    if (pageRes.status !== 200) {
      await pageRes.body.dump().catch(() => {});
      throw new ResolverError(`thedaddy stream page returned HTTP ${pageRes.status}`, true);
    }
    const page = (await readBodyWithCap(pageRes.body, 1024 * 1024)).toString('utf8');
    const iframeUrl = parseDaddyIframe(page)
      ?? (/^dl-\d+$/i.test(channel.id)
        ? `${DEMBED_FALLBACK_HOST}/premiumtv/daddy.php?id=${channel.id.slice(3)}`
        : null);
    if (!iframeUrl) {
      throw new ResolverError('thedaddy stream page did not contain the player iframe (upstream layout changed?)', true);
    }

    const playerRes = await fetchUpstream(iframeUrl, {
      headers: { 'user-agent': DADDY_UA, referer: THE_DADDY_REFERER },
      timeoutMs: timeout,
    });
    if (playerRes.status !== 200) {
      await playerRes.body.dump().catch(() => {});
      throw new ResolverError(`dembed player page returned HTTP ${playerRes.status}`, true);
    }
    const html = (await readBodyWithCap(playerRes.body, 2 * 1024 * 1024)).toString('utf8');
    const src = parseDembedSrc(html);
    if (!src) {
      throw new ResolverError('dembed player page did not expose a manifest URL (upstream layout changed?)', true);
    }

    return {
      url: src,
      headers: { 'user-agent': DADDY_UA },
      expiresAt: Date.now() + RESOLVE_TTL_MS,
    };
  },
};
