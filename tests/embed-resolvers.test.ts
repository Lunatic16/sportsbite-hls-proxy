import { describe, expect, it } from 'vitest';
import { decodeTimPayload, parseShoewikiTk, shoewikiEmbedUrl, SHOEWIKI_UA } from '../src/server/resolvers/shoewiki';
import { parseDaddyIframe, parseDembedSrc, daddyEmbedUrl } from '../src/server/resolvers/daddy';
import { matchoraChannelId } from '../src/server/resolvers/matchora';
import { CLIENT_DIRECT_RESOLVERS, resolverKindFor } from '../src/server/resolvers';
import { ResolverError } from '../src/server/channels/types';
import type { Channel } from '../src/server/channels/types';

function channelOf(id: string, options?: Record<string, unknown>): Channel {
  return { id, name: id, resolver: 'custom', options };
}

describe('decodeTimPayload (shoewiki /p/ handshake)', () => {
  it('reverses the byte-exact XOR stream into the manifest URL', () => {
    // Build a payload exactly the way the upstream does: encrypt the URL with
    // the tk + k0 stream, prefix the stream seed.
    const tk = '7e5cb7a987c2f6ba61fb4420e23bb111';
    const url = 'https://tims-001.servehttp.com/main/secure/d1849f601d5e3f4521816d8dbcd342036addb2cc99875e13b62ae2b7ac877d5c/1796342714/abc-usa.m3u8';
    const k0 = 0xd0;
    const payload = Buffer.alloc(url.length + 1);
    payload[0] = k0;
    for (let i = 0; i < url.length; i++) {
      payload[i + 1] =
        (url.charCodeAt(i) ^ tk.charCodeAt(i % tk.length)) ^ ((k0 + i) & 0xff);
    }
    expect(decodeTimPayload(payload, tk)).toBe(url);
  });

  it('rejects truncated payloads', () => {
    expect(() => decodeTimPayload(Buffer.from([1, 2, 3]), 'abc')).toThrow(ResolverError);
  });
});

describe('parseShoewikiTk', () => {
  it('extracts the meta token', () => {
    const html = '<meta name="tk" content="e690282cc1d42888c7887300e383f36c">';
    expect(parseShoewikiTk(html)).toBe('e690282cc1d42888c7887300e383f36c');
  });

  it('throws a retryable error when the token is missing', () => {
    expect(() => parseShoewikiTk('<html><body>offline</body></html>')).toThrow(ResolverError);
  });
});

describe('shoewikiEmbedUrl', () => {
  it('prefers options.embedUrl', () => {
    expect(shoewikiEmbedUrl(channelOf('tim-abc', { embedUrl: 'https://shoewiki.click/x-1' }))).toBe(
      'https://shoewiki.click/x-1',
    );
  });

  it('fails with a clear message when the embed URL is missing', () => {
    expect(() => shoewikiEmbedUrl(channelOf('tim-abc'))).toThrow(/re-import from the sportsbite catalog/);
  });
});

describe('daddy parsers', () => {
  it('finds the dembed iframe regardless of attribute order', () => {
    const html = '<iframe src="https://dembed.st/premiumtv/daddy.php?id=51" width="100%" id="thatframe">';
    expect(parseDaddyIframe(html)).toBe('https://dembed.st/premiumtv/daddy.php?id=51');
  });

  it('finds the const SRC manifest on the player page', () => {
    const html = '<script>const SRC = "https://edge.wedd48c.top/premium51/index.m3u8";</script>';
    expect(parseDembedSrc(html)).toBe('https://edge.wedd48c.top/premium51/index.m3u8');
  });

  it('derives the thedaddy embed URL from a dl-<digits> id as a fallback', () => {
    expect(daddyEmbedUrl(channelOf('dl-51'))).toBe('https://thedaddy.li/stream/stream-51.php');
  });
});

describe('matchoraChannelId', () => {
  it('accepts the current mc- family and the legacy xm- one', () => {
    expect(matchoraChannelId(channelOf('mc-49226'))).toBe('49226');
    expect(matchoraChannelId(channelOf('xm-1234'))).toBe('1234');
    expect(matchoraChannelId(channelOf('other', { sourceId: 'mc-77' }))).toBe('77');
    expect(() => matchoraChannelId(channelOf('tim-abc'))).toThrow(/mc-<digits> \/ xm-<digits>/);
  });
});

describe('client-direct routing', () => {
  it('serves shoewiki and daddy channels via redirect', () => {
    expect(CLIENT_DIRECT_RESOLVERS.has('shoewiki')).toBe(true);
    expect(CLIENT_DIRECT_RESOLVERS.has('daddy')).toBe(true);
    expect(CLIENT_DIRECT_RESOLVERS.has('matchora')).toBe(false);
  });

  it('resolves the effective resolver kind for custom channels', () => {
    expect(resolverKindFor({ resolver: 'custom', options: { custom: 'shoewiki' } })).toBe('shoewiki');
    expect(resolverKindFor({ resolver: 'static', options: {} })).toBe('static');
  });
});

describe('shoewiki UA', () => {
  it('is a browser-grade desktop UA (the upstream requires one)', () => {
    expect(SHOEWIKI_UA).toMatch(/Chrome\/\d+/);
  });
});
