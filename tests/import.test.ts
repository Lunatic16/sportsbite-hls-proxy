import { describe, expect, it } from 'vitest';
import {
  channelsFromSportsbiteCatalog,
  channelsFromM3u,
  sanitizeText,
  resolverForSportsbiteId,
} from '../src/server/channels/import';
import { resetConfigForTests } from '../src/server/config';
import { slugify } from '../src/server/channels/store';
import { deriveSportsbiteStreamUrl } from '../src/server/resolvers/sportsbite';

describe('slugify', () => {
  it('slugs names and ids', () => {
    expect(slugify('beIN SPORTS USA!')).toBe('bein-sports-usa');
    expect(slugify('  ---  ')).toBe('channel');
    expect(slugify('Éé Çç')).toBe('ee-cc');
  });
});

describe('sportsbite derivation', () => {
  it('maps every documented prefix', () => {
    expect(deriveSportsbiteStreamUrl('tsc-acc-network')).toBe('https://sportsbite.org/tsc/acc-network');
    expect(deriveSportsbiteStreamUrl('mtc-396314')).toBe('https://sportsbite.org/mtc/396314');
    expect(deriveSportsbiteStreamUrl('247-beinsportsus')).toBe('https://sportsbite.org/247/beinsportsus');
    expect(deriveSportsbiteStreamUrl('t247-abc')).toBe('https://sportsbite.org/t247/abc');
    expect(deriveSportsbiteStreamUrl('cv-ae-usa')).toBe('https://sportsbite.org/cv/ae-usa');
  });

  it('rejects unknown prefixes', () => {
    expect(() => deriveSportsbiteStreamUrl('zzz-foo')).toThrow(/unknown sportsbite id prefix/);
    expect(() => deriveSportsbiteStreamUrl('247-')).toThrow();
  });
});

describe('resolverForSportsbiteId', () => {
  it('routes the 2026-12 catalog families', () => {
    expect(resolverForSportsbiteId('mc-49226')).toBe('matchora');
    expect(resolverForSportsbiteId('xm-1234')).toBe('matchora');
    expect(resolverForSportsbiteId('tim-abc')).toBe('shoewiki');
    expect(resolverForSportsbiteId('dl-51')).toBe('daddy');
    expect(resolverForSportsbiteId('tsc-acc-network')).toBe('sportsbite');
  });
});

describe('channelsFromSportsbiteCatalog', () => {
  const catalog = JSON.stringify({
    total: 8,
    channels: [
      {
        id: 'mc-49226',
        name: 'beIN Sport 1 EN UK HD',
        category: 'Sports',
        status: 'online',
        format: 'iframe',
        iframe_url: 'https://matchora.st/embed/channel/49226',
        logo_url: 'http://l/bein.png',
      },
      {
        id: 'tim-abc',
        name: 'ABC',
        category: 'Entertainment',
        status: 'online',
        format: 'iframe',
        iframe_url: 'https://shoewiki.click/nhmzkzez-3028',
      },
      {
        id: 'dl-51',
        name: 'ABC USA',
        category: 'Entertainment',
        status: 'online',
        format: 'iframe',
        iframe_url: 'https://thedaddy.li/stream/stream-51.php',
      },
      { id: 'tim-broken', name: 'No embed URL', status: 'online' },
      { id: 'mc-bad', name: 'Not digits', status: 'online' },
      { id: 'mc-offline', name: 'Offline', status: 'offline', iframe_url: 'https://matchora.st/embed/channel/1' },
      // Legacy families — the 2026-12-03 catalog swap killed them (410).
      { id: 'tsc-acc-network', name: 'ACC Network (dead)', status: 'online', browser_playable: true },
      { id: 'mtc-396314', name: 'Disney (dead)', status: 'online', browser_playable: true },
      { id: '247-beinsportsus', name: 'beIN 247 (dead)', status: 'online', browser_playable: true },
      { id: 't247-abc', name: 'ABC 247 (dead)', status: 'online', browser_playable: true },
      { id: 'weird-unknown-prefix', name: 'Unknown', status: 'online', browser_playable: true },
    ],
  });

  it('imports the mc-/tim-/dl- families and skips dead ones', () => {
    const out = channelsFromSportsbiteCatalog(catalog);
    expect(out.map((c) => c.id).sort()).toEqual(['dl-51', 'mc-49226', 'tim-abc']);

    const mc = out.find((c) => c.id === 'mc-49226')!;
    expect(mc.resolver).toBe('custom');
    expect(mc.options?.['custom']).toBe('matchora');
    expect(mc.options?.['sourceId']).toBe('mc-49226');
    expect(mc.options?.['embedUrl']).toBe('https://matchora.st/embed/channel/49226');

    const tim = out.find((c) => c.id === 'tim-abc')!;
    expect(tim.options?.['custom']).toBe('shoewiki');
    expect(tim.options?.['embedUrl']).toBe('https://shoewiki.click/nhmzkzez-3028');

    const dl = out.find((c) => c.id === 'dl-51')!;
    expect(dl.options?.['custom']).toBe('daddy');
  });

  it('imports dead families again when ALLOW_DEAD_SOURCES=true', () => {
    process.env['ALLOW_DEAD_SOURCES'] = 'true';
    resetConfigForTests();
    try {
      const out = channelsFromSportsbiteCatalog(catalog);
      expect(out.map((c) => c.id).sort()).toEqual([
        '247-beinsportsus', 'dl-51', 'mc-49226', 'mtc-396314',
        't247-abc', 'tim-abc', 'tsc-acc-network',
      ]);
    } finally {
      delete process.env['ALLOW_DEAD_SOURCES'];
      resetConfigForTests();
    }
  });

  it('marks them as custom resolver channels with group + logo + tvgId', () => {
    const out = channelsFromSportsbiteCatalog(catalog);
    const mc = out.find((c) => c.id === 'mc-49226')!;
    expect(mc.group).toBe('Sports');
    expect(mc.logo).toBe('http://l/bein.png');
    expect(mc.tvgId).toBe('mc-49226');
  });
});

describe('channelsFromM3u', () => {
  const m3u = [
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="tok-1" tvg-name="Token Channel" group-title="News",Token Channel',
    'https://cdn.example/live/tok.m3u8?token=abc&expires=123',
    '#EXTINF:-1 tvg-id="plain-1" tvg-name="Plain",Plain Channel',
    'https://cdn.example/live/plain.m3u8',
  ].join('\n');

  it('skips sportsbite URL entries whose upstream families are dead', () => {
    const withLegacy = m3u + [
      '',
      '#EXTINF:-1 tvg-id="mtc-1" tvg-name="Disney Channel" group-title="Kids",Disney Channel',
      'https://sportsbite.org/mtc-embed/embed/396314',
      '#EXTINF:-1 tvg-id="sb-1" tvg-name="beIN SPORTS USA" group-title="Sports",beIN SPORTS USA',
      'https://sportsbite.org/247/beinsportsus',
    ].join('\n');
    const out = channelsFromM3u(withLegacy, {});
    expect(out.map((c) => c.id).sort()).toEqual(['plain-1', 'tok-1']);
  });

  it('maps legacy sportsbite URLs to the sportsbite resolver when dead sources are allowed', () => {
    process.env['ALLOW_DEAD_SOURCES'] = 'true';
    resetConfigForTests();
    try {
      const withLegacy = m3u + [
        '',
        '#EXTINF:-1 tvg-id="mtc-1" tvg-name="Disney Channel" group-title="Kids",Disney Channel',
        'https://sportsbite.org/mtc-embed/embed/396314',
        '#EXTINF:-1 tvg-id="sb-1" tvg-name="beIN SPORTS USA" group-title="Sports",beIN SPORTS USA',
        'https://sportsbite.org/247/beinsportsus',
      ].join('\n');
      const out = channelsFromM3u(withLegacy, {});
      const mtc = out.find((c) => c.name === 'Disney Channel')!;
      expect(mtc.options?.['custom']).toBe('sportsbite');
      expect(mtc.options?.['sourceId']).toBe('mtc-396314');
      const bein = out.find((c) => c.name === 'beIN SPORTS USA')!;
      expect(bein.resolver).toBe('custom');
      expect(bein.options?.['custom']).toBe('sportsbite');
      expect(bein.group).toBe('Sports');
    } finally {
      delete process.env['ALLOW_DEAD_SOURCES'];
      resetConfigForTests();
    }
  });

  it('creates static channels and flags tokenized URLs with a TTL', () => {
    const out = channelsFromM3u(m3u, {});
    const tok = out.find((c) => c.id === 'tok-1')!;
    expect(tok.resolver).toBe('static');
    expect(tok.url).toBe('https://cdn.example/live/tok.m3u8?token=abc&expires=123');
    expect(tok.options?.['ttlSeconds']).toBe(300);
    const plain = out.find((c) => c.id === 'plain-1')!;
    expect(plain.resolver).toBe('static');
    expect(plain.options?.['ttlSeconds']).toBeUndefined();
  });

  it('asM3uSource mode wires channels to the saved source file', () => {
    const out = channelsFromM3u(m3u, { asM3uSource: true, sourcePath: '/data/source.m3u' });
    const plain = out.find((c) => c.id === 'plain-1')!;
    expect(plain.resolver).toBe('m3u-source');
    expect(plain.options?.['source']).toBe('/data/source.m3u');
    expect((plain.options?.['match'] as Record<string, string>)['tvgId']).toBe('plain-1');
  });

  it('sanitizes names with quotes/newlines and dedupes ids', () => {
    const dirty = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="a" tvg-name="Bad"name",Bad"name',
      'http://x/1.m3u8',
      '#EXTINF:-1 tvg-id="a" tvg-name="Dup",Dup',
      'http://x/2.m3u8',
    ].join('\n');
    const out = channelsFromM3u(dirty, {});
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe('a');
    expect(out[0].name).not.toContain('"');
    expect(out[1].id).not.toBe('a');
  });
});

describe('sanitizeText', () => {
  it('strips control characters, quotes and backslashes', () => {
    expect(sanitizeText('ok"fine\\path')).toBe('okfinepath');
    expect(sanitizeText('a\nb\tc')).toBe('a b c');
    expect(sanitizeText('', 'fallback')).toBe('fallback');
  });
});
