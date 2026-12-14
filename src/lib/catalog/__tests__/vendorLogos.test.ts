import {
  LOADED_URIS,
  buildProviderIconMap,
  clearVendorLogoCaches,
  evictLoaded,
  initialsForVendor,
  loadedEpoch,
  markLoaded,
  normalizeVendor,
  vendorLogoCandidates,
  type ProviderIconMap,
} from '../vendorLogos';

/** The best single candidate, or `null` — the shape the deleted `vendorLogoUrl` had. */
function vendorLogoUrl(
  name: string,
  icons: ProviderIconMap = {},
  kind: 'author' | 'provider' = 'author'
): string | null {
  return vendorLogoCandidates(name, icons, kind)[0] ?? null;
}

/**
 * React Native's Blob `URL` simulated: `hostname` is a raw regex capture
 * over the input string (`/^https?:\/\/(?:[^@]+@)?([^:\/?#]+)/`), with no
 * WHATWG IPv4 normalisation or percent-decoding. Node's URL hides the
 * whole class of non-canonical IP spellings by normalising them to a
 * dotted quad up front, so pins for those spellings need this stub to mean
 * anything: under it, `https://127.1/` really does present hostname
 * `127.1`, exactly as on device.
 */
const RealURLForTest = URL;
class RnLikeURL extends RealURLForTest {
  private readonly rawInput: string;
  constructor(input: string | URL, base?: string | URL) {
    super(input, base);
    this.rawInput = typeof input === 'string' ? input : input.href;
    const raw = this.rawInput;
    const parsedHostname = Object.getOwnPropertyDescriptor(
      RealURLForTest.prototype,
      'hostname'
    )?.get;
    Object.defineProperty(this, 'hostname', {
      get: () => {
        let rest: string | null = null;
        const schemeEnd = raw.indexOf('://');
        if (schemeEnd !== -1) rest = raw.slice(schemeEnd + 3);
        else if (raw.startsWith('//')) rest = raw.slice(2);
        if (rest === null) {
          return parsedHostname ? parsedHostname.call(this) : '';
        }
        let authorityEnd = rest.length;
        for (const separator of ['/', '?', '#', '\\', ':']) {
          const idx = rest.indexOf(separator);
          if (idx !== -1 && idx < authorityEnd) authorityEnd = idx;
        }
        let authority = rest.slice(0, authorityEnd);
        const at = authority.lastIndexOf('@');
        if (at !== -1) authority = authority.slice(at + 1);
        // A port colon after an IPv6 bracket is consumed by the same
        // separator scan above only when it precedes any `/`; brackets keep
        // their colons in practice for the spellings exercised here.
        return authority.toLowerCase();
      },
    });
  }
}

function withRnLikeUrl(run: () => void): void {
  globalThis.URL = RnLikeURL as unknown as typeof URL;
  try {
    run();
  } finally {
    globalThis.URL = RealURLForTest;
  }
}

describe('normalizeVendor', () => {
  it('folds the author slug, the provider name and the variant prefix together', () => {
    expect(normalizeVendor('aion-labs')).toBe('aionlabs');
    expect(normalizeVendor('AionLabs')).toBe('aionlabs');
    expect(normalizeVendor('~aion-labs')).toBe('aionlabs');
    expect(normalizeVendor('  Meta-Llama ')).toBe('metallama');
  });

  it('keeps fully non-ASCII names instead of collapsing them to an empty key', () => {
    // CJK/Arabic/Cyrillic provider names stripped to '' on both the build
    // and lookup side under the old [^a-z0-9] class, so no spelling resolved.
    expect(normalizeVendor('中文实验室')).toBe('中文实验室');
    expect(normalizeVendor('مختبر النماذج')).toBe('مختبرالنماذج');
    expect(normalizeVendor('Лаборатория')).toBe('лаборатория');
    expect(normalizeVendor('~  Café-Labs ')).toBe('cafélabs');
  });

  it('keys composed and decomposed spellings identically (NFC)', () => {
    expect(normalizeVendor('Café Labs')).toBe(normalizeVendor('Café Labs'));
  });

  it('coerces a non-string name to no key instead of throwing', () => {
    // A malformed provider record must never throw `name.trim is not a
    // function` in every VendorLogo reading the map.
    for (const bad of [42, null, undefined, {}, [], true]) {
      expect(() => normalizeVendor(bad as unknown as string)).not.toThrow();
      expect(normalizeVendor(bad as unknown as string)).toBe('');
    }
    expect(vendorLogoCandidates(42 as unknown as string)).toEqual([]);
  });
});

describe('initialsForVendor', () => {
  it('derives initials from a fully non-ASCII name instead of ?', () => {
    expect(initialsForVendor('中文实验室')).toBe('中');
    expect(initialsForVendor('مختبر النماذج')).toBe('ما');
    expect(initialsForVendor('Лаборатория ИИ')).toBe('ЛИ');
  });

  it('keeps the ASCII behaviour: variant prefix stripped, two parts, upper-cased', () => {
    expect(initialsForVendor('~aion-labs')).toBe('AL');
    expect(initialsForVendor('anthropic')).toBe('A');
    expect(initialsForVendor('🚀 lab')).toBe('L');
  });

  it('falls back to the first grapheme of the label when no letter/number part exists', () => {
    expect(initialsForVendor('🚀')).toBe('🚀');
    expect(initialsForVendor('☀ sunshine')).toBe('S');
  });

  it('reserves ? for a genuinely empty label', () => {
    expect(initialsForVendor('')).toBe('?');
    expect(initialsForVendor('   ')).toBe('?');
    expect(initialsForVendor('~')).toBe('?');
  });

  it('coerces a non-string label to ? instead of throwing', () => {
    for (const bad of [42, null, undefined, {}]) {
      expect(() => initialsForVendor(bad as unknown as string)).not.toThrow();
      expect(initialsForVendor(bad as unknown as string)).toBe('?');
    }
  });
});

describe('initialsForVendor segmenter caching', () => {
  const intl = Intl as unknown as { Segmenter: unknown };
  const originalSegmenter = intl.Segmenter;

  afterEach(() => {
    intl.Segmenter = originalSegmenter;
  });

  function freshModule(): typeof import('../vendorLogos') {
    let mod: typeof import('../vendorLogos') | undefined;
    jest.isolateModules(() => {
      mod = require('../vendorLogos') as typeof import('../vendorLogos');
    });
    if (!mod) throw new Error('isolated vendorLogos module did not load');
    return mod;
  }

  it('constructs Intl.Segmenter at most once, and never for plain ASCII slugs', () => {
    let constructions = 0;
    class CountingSegmenter extends (originalSegmenter as typeof Intl.Segmenter) {
      constructor() {
        super(undefined, { granularity: 'grapheme' });
        constructions += 1;
      }
    }
    intl.Segmenter = CountingSegmenter;
    const mod = freshModule();

    // ASCII fast path: no segmenter construction at all, however often called.
    expect(mod.initialsForVendor('anthropic labs')).toBe('AL');
    expect(mod.initialsForVendor('anthropic labs')).toBe('AL');
    expect(mod.initialsForVendor('openai')).toBe('O');
    expect(constructions).toBe(0);

    // Non-ASCII names share the single lazily-built segmenter; repeats hit
    // the initials memo instead of segmenting again.
    expect(mod.initialsForVendor('中文实验室')).toBe('中');
    expect(mod.initialsForVendor('中文实验室')).toBe('中');
    expect(mod.initialsForVendor('Лаборатория ИИ')).toBe('ЛИ');
    expect(constructions).toBe(1);
  });

  it('caches the construction failure and falls back to the first code point', () => {
    let attempts = 0;
    class ThrowingSegmenter {
      constructor() {
        attempts += 1;
        throw new Error('no ICU data');
      }
    }
    intl.Segmenter = ThrowingSegmenter;
    const mod = freshModule();

    expect(mod.initialsForVendor('中文实验室')).toBe('中');
    expect(mod.initialsForVendor('🚀')).toBe('🚀');
    expect(mod.initialsForVendor('مختبر النماذج')).toBe('ما');
    // The failure is memoized: later non-ASCII calls do not retry construction.
    expect(attempts).toBe(1);
  });

  it('works when Intl.Segmenter does not exist at all', () => {
    intl.Segmenter = undefined;
    const mod = freshModule();

    expect(mod.initialsForVendor('中文实验室')).toBe('中');
    expect(mod.initialsForVendor('🚀')).toBe('🚀');
    expect(mod.initialsForVendor('anthropic')).toBe('A');
    expect(mod.initialsForVendor('')).toBe('?');
  });
});

describe('vendorLogoUrl with the static table alone', () => {
  it('serves a hosted mark from openrouter.ai when the site has one', () => {
    expect(vendorLogoUrl('anthropic')).toBe('https://openrouter.ai/images/icons/Anthropic.svg');
    expect(vendorLogoUrl('~openai')).toBe('https://openrouter.ai/images/icons/OpenAI.svg');
    expect(vendorLogoUrl('meta-llama')).toBe('https://openrouter.ai/images/icons/Meta.png');
  });

  it('routes a homepage favicon through the openrouter.ai proxy only', () => {
    const candidates = vendorLogoCandidates('aion-labs');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatch(
      /^https:\/\/openrouter\.ai\/api\/frontend\/v1\/image-proxy\?url=/
    );
    expect(decodeURIComponent(candidates[0]!.split('url=')[1]!)).toContain('faviconV2');
    // No direct fallback to Google's favicon service: the privacy summary
    // promises requests go only to openrouter.ai.
    expect(candidates[0]).not.toContain('t0.gstatic.com/faviconV2?client=SOCIAL');
  });

  it('falls back to the static table when the live provider icon URL is rejected', () => {
    for (const bad of [
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
      'https://user:pass@example.com/icon.png',
      'https://exa mple.com/icon.png',
    ]) {
      const badIcons = { anthropic: bad, openai: bad };
      expect(vendorLogoCandidates('anthropic', badIcons, 'provider')).toEqual([
        'https://openrouter.ai/images/icons/Anthropic.svg',
      ]);
      expect(vendorLogoCandidates('openai', badIcons, 'provider')).toEqual([
        'https://openrouter.ai/images/icons/OpenAI.svg',
      ]);
    }
    // No table entry behind it: still nothing, so initials render.
    expect(
      vendorLogoCandidates(
        'brand-new-lab',
        { brandnewlab: 'data:image/png;base64,AAAA' },
        'provider'
      )
    ).toEqual([]);
  });

  it('answers nothing for a lab it has no source for, so initials render', () => {
    expect(vendorLogoUrl('some-brand-new-lab')).toBeNull();
    expect(vendorLogoCandidates('')).toEqual([]);
    expect(vendorLogoCandidates('~')).toEqual([]);
  });
});

describe('buildProviderIconMap', () => {
  const providers = [
    {
      slug: 'new-lab',
      displayName: 'New Lab',
      name: 'NewLab',
      icon: { url: '/images/icons/NewLab.svg' },
    },
    {
      slug: 'remote-lab',
      displayName: 'Remote',
      icon: { url: 'https://t0.gstatic.com/faviconV2?url=https://remote.ai&size=256' },
    },
    { slug: 'no-icon', displayName: 'No Icon', icon: null },
    { slug: 'aion-labs', displayName: 'AionLabs', icon: { url: '/images/icons/Aion.png' } },
  ];
  const icons = buildProviderIconMap(providers);

  it('keys every spelling the app may meet, and skips providers without an icon', () => {
    expect(icons.newlab).toBe('/images/icons/NewLab.svg');
    expect(icons.remotelab).toContain('faviconV2');
    expect(icons.remote).toContain('faviconV2');
    expect('noicon' in icons).toBe(false);
  });

  it('lets a lab the table does not know resolve from the live list', () => {
    expect(vendorLogoUrl('new-lab', icons)).toBe('https://openrouter.ai/images/icons/NewLab.svg');
    const candidates = vendorLogoCandidates('remote-lab', icons);
    // External icon URLs are proxied-only now (item 51): the raw third-party
    // URL is never fetched directly, so no device IP leaks to that host.
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toContain('/image-proxy?url=');
    expect(candidates[0]).not.toMatch(/^https:\/\/t0\.gstatic\.com/);
  });

  it('memoizes the build behind the providers array identity', () => {
    // The `select` that calls this re-runs per render; the same array
    // reference (structural sharing) must return the same map object so
    // subscribers do not re-render on a rebuild that changed nothing.
    expect(buildProviderIconMap(providers)).toBe(icons);
    const rebuilt = buildProviderIconMap([...providers]);
    expect(rebuilt).not.toBe(icons);
    expect(rebuilt).toEqual(icons);
    // …and the single-entry cache now keys on the new reference.
    expect(buildProviderIconMap(providers)).not.toBe(icons);
  });

  it('resolves a fully non-ASCII provider name from the live list', () => {
    // Build and lookup share `normalizeVendor`; with the ASCII-only class
    // both keyed '' and the provider's icon was recorded under no key.
    const map = buildProviderIconMap([
      { slug: 'unknown-slug', displayName: '中文实验室', icon: { url: '/images/icons/CJK.svg' } },
    ]);
    expect(vendorLogoCandidates('中文实验室', map)).toEqual([
      'https://openrouter.ai/images/icons/CJK.svg',
    ]);
  });

  it('skips rows whose slug/displayName/name is not a string instead of throwing', () => {
    // One malformed record must not blank every logo: the bad spellings are
    // skipped (no '' key, no throw) and a well-formed sibling still records.
    const bad = [
      { slug: 42, displayName: 'Numeric Slug', name: 'NumericSlug', icon: { url: '/i/N.svg' } },
      {
        slug: 'object-name',
        displayName: { en: 'Object' },
        name: ['Array'],
        icon: { url: '/i/O.svg' },
      },
      { slug: 'good-lab', displayName: 'Good Lab', icon: { url: '/images/icons/Good.svg' } },
    ] as unknown as typeof providers;
    let map: ReturnType<typeof buildProviderIconMap> | undefined;
    expect(() => {
      map = buildProviderIconMap(bad);
    }).not.toThrow();
    expect(Object.hasOwn(map ?? {}, '')).toBe(false);
    // Only the non-string spellings are skipped: the numeric-slug row's
    // string displayName/name still record, and the object/array spellings
    // of the second row add no keys while its string slug does.
    expect(map?.['numericslug']).toBe('/i/N.svg');
    expect(map?.['objectname']).toBe('/i/O.svg');
    expect(map?.['goodlab']).toBe('/images/icons/Good.svg');
  });

  it('prefers the author table for a lab, and the live list for a provider', () => {
    expect(vendorLogoUrl('aion-labs', icons, 'author')).toContain('image-proxy');
    expect(vendorLogoUrl('AionLabs', icons, 'provider')).toBe(
      'https://openrouter.ai/images/icons/Aion.png'
    );
  });
});

describe('candidate fallback chain', () => {
  it('flattens table then live list (author) / live list then table (provider)', () => {
    const both = {
      anthropic: 'https://t0.gstatic.com/faviconV2?url=https://anthropic.example&size=256',
    };
    const author = vendorLogoCandidates('anthropic', both, 'author');
    expect(author).toHaveLength(2);
    expect(author[0]).toBe('https://openrouter.ai/images/icons/Anthropic.svg');
    expect(author[1]).toContain('/image-proxy?url=');
    const provider = vendorLogoCandidates('anthropic', both, 'provider');
    expect(provider).toHaveLength(2);
    expect(provider[0]).toContain('/image-proxy?url=');
    expect(provider[1]).toBe('https://openrouter.ai/images/icons/Anthropic.svg');
    // The gstatic size rewrite still applies to proxied https URLs.
    expect(decodeURIComponent(provider[0]!.split('url=')[1]!)).toContain('size=128');
  });

  it('deduplicates identical candidates from both sources', () => {
    const same = { anthropic: 'https://openrouter.ai/images/icons/Anthropic.svg' };
    expect(vendorLogoCandidates('anthropic', same, 'author')).toEqual([
      'https://openrouter.ai/images/icons/Anthropic.svg',
    ]);
  });
});

describe('icon URL hardening', () => {
  it('rejects http: external and first-party icon URLs', () => {
    expect(
      vendorLogoCandidates('new-lab', { newlab: 'http://example.com/icon.png' }, 'provider')
    ).toEqual([]);
    // Falls back to the static table instead of proxying plaintext.
    expect(
      vendorLogoCandidates('anthropic', { anthropic: 'http://example.com/icon.png' }, 'provider')
    ).toEqual(['https://openrouter.ai/images/icons/Anthropic.svg']);
    expect(
      vendorLogoCandidates('new-lab', { newlab: 'http://openrouter.ai/images/icons/X.svg' })
    ).toEqual([]);
  });

  it('rejects private/loopback/literal-IP and overlong URLs', () => {
    for (const bad of [
      'https://169.254.169.254/latest/meta-data',
      'https://127.0.0.1:8443/icon.png',
      'https://127.0.0.1/icon.png',
      'https://localhost/icon.png',
      'https://printer.local/icon.png',
      'https://svc.internal/icon.png',
      'https://[::1]/icon.png',
      `https://example.com/${'a'.repeat(2100)}`,
    ]) {
      expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
    }
  });

  it('rejects non-canonical IP spellings that a WHATWG fetcher normalises to private addresses', () => {
    // Each of these is read by a WHATWG parser (the image-proxy's server
    // fetcher) as 127.0.0.1 or 169.254.169.254. On native, RN's Blob URL
    // never normalises them, so a denylist matching only canonical
    // dotted-quads / single integers / single hex tokens lets them through
    // to the proxy. The predicate must reject the spellings themselves:
    // short forms, single-short last labels, hex-first-label, octal, and
    // percent-encoded digits.
    const spellings = [
      'https://127.1/icon.png',
      'https://127.0.1/icon.png',
      'https://0.0/icon.png',
      'https://169.254.43518/latest/meta-data',
      'https://0x7f.0.0.1/icon.png',
      'https://0x7f.1/icon.png',
      'https://0177.1/icon.png',
      'https://%31%32%37.0.0.1/icon.png',
      'https://2130706433/icon.png',
      'https://0x7f000001/icon.png',
    ];
    for (const bad of spellings) {
      expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
    }
    // The same spellings under RN's raw-hostname URL (Jest's WHATWG parser
    // would otherwise normalise them before the predicate ever sees them),
    // direct and nested: as an image-proxy `url=` target and as a
    // faviconV2 inner target the layer the proxy actually fetches must be
    // the layer that was rejected.
    withRnLikeUrl(() => {
      for (const bad of spellings) {
        expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
        const nested = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${encodeURIComponent(bad)}`;
        expect(vendorLogoCandidates('new-lab', { newlab: nested })).toEqual([]);
        const nestedTwice = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${encodeURIComponent(nested)}`;
        expect(vendorLogoCandidates('new-lab', { newlab: nestedTwice })).toEqual([]);
      }
      const faviconInner = 'https://t0.gstatic.com/faviconV2?url=https://127.1/icon.png&size=256';
      expect(vendorLogoCandidates('new-lab', { newlab: faviconInner }, 'provider')).toEqual([]);
      const faviconNested = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${encodeURIComponent(faviconInner)}`;
      expect(vendorLogoCandidates('new-lab', { newlab: faviconNested })).toEqual([]);
      // Positive control under the same raw parser: an ordinary public
      // host, and a legal trailing-dot FQDN, still validate.
      expect(
        vendorLogoCandidates('new-lab', { newlab: 'https://cdn.example.com/icon.png' }, 'provider')
      ).toHaveLength(1);
      expect(
        vendorLogoCandidates('new-lab', { newlab: 'https://newlab.ai./icon.png' }, 'provider')
      ).toHaveLength(1);
    });
  });

  it('rewrites the first-party faviconV2 size to 128', () => {
    const icons = {
      newlab: 'https://openrouter.ai/faviconV2?url=https://newlab.ai&size=256',
    };
    expect(vendorLogoCandidates('new-lab', icons)[0]).toContain('size=128');
  });

  it('rejects whitespace-only and empty icon URLs instead of treating them as the homepage', () => {
    expect(vendorLogoCandidates('new-lab', { newlab: ' ' }, 'provider')).toEqual([]);
    expect(vendorLogoCandidates('new-lab', { newlab: '' }, 'provider')).toEqual([]);
    expect(vendorLogoCandidates('new-lab', { newlab: '  \n\t ' }, 'provider')).toEqual([]);
    // Not recorded by the map build either: a truthy ' ' must not become a
    // provider's recorded icon.
    const map = buildProviderIconMap([{ slug: 'blank-lab', icon: { url: ' ' } }]);
    expect(Object.hasOwn(map, 'blanklab')).toBe(false);
    expect(vendorLogoCandidates('blank-lab', map, 'provider')).toEqual([]);
  });

  it('rejects a double-nested proxy whose innermost target is private', () => {
    // The unwrap-one-layer hole: the outer layer is first-party, the middle
    // layer is another proxy, and only the innermost target is the
    // link-local metadata address. Validating one layer and short-circuiting
    // first-party inners accepted this live.
    const innermost = encodeURIComponent('http://169.254.169.254/latest/meta-data');
    const middle = encodeURIComponent(
      `https://openrouter.ai/api/frontend/v1/image-proxy?url=${innermost}`
    );
    const outer = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${middle}`;
    expect(vendorLogoCandidates('new-lab', { newlab: outer })).toEqual([]);
    // The same shape ending at a legitimate public target still validates.
    const goodInnermost = encodeURIComponent('https://cdn.example.com/icon.png');
    const goodMiddle = encodeURIComponent(
      `https://openrouter.ai/api/frontend/v1/image-proxy?url=${goodInnermost}`
    );
    const goodOuter = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${goodMiddle}`;
    const [goodCandidate] = vendorLogoCandidates('new-lab', { newlab: goodOuter });
    expect(goodCandidate).toContain('/image-proxy?url=');
  });

  it('rejects nesting past the bound even when the innermost target is public', () => {
    const wrap = (target: string): string =>
      `https://openrouter.ai/api/frontend/v1/image-proxy?url=${encodeURIComponent(target)}`;
    let url = 'https://cdn.example.com/icon.png';
    for (let i = 0; i < 5; i += 1) url = wrap(url);
    expect(vendorLogoCandidates('new-lab', { newlab: url })).toEqual([]);
  });

  it('validates the faviconV2 inner url= target, not just its size', () => {
    // The gstatic `url=` parameter is the actual fetch target. A private or
    // plaintext inner must reject whether the favicon URL arrives bare,
    // proxied, or nested inside a first-party proxy URL.
    for (const bad of [
      'https://t0.gstatic.com/faviconV2?url=http://169.254.169.254/latest/meta-data&size=256',
      'https://t0.gstatic.com/faviconV2?url=https://127.0.0.1/icon.png&size=256',
      'https://t0.gstatic.com/faviconV2?url=http://example.com/icon.png&size=256',
    ]) {
      expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
      const proxied = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${encodeURIComponent(bad)}`;
      expect(vendorLogoCandidates('new-lab', { newlab: proxied })).toEqual([]);
    }
    // A public https inner still validates, with the size rewritten.
    const [candidate] = vendorLogoCandidates(
      'new-lab',
      { newlab: 'https://t0.gstatic.com/faviconV2?url=https://newlab.ai&size=256' },
      'provider'
    );
    expect(candidate).toContain('/image-proxy?url=');
    expect(decodeURIComponent(candidate!.split('url=')[1]!)).toContain('size=128');
  });

  it('rejects single-label and metadata hostnames', () => {
    for (const bad of [
      'https://metadata.google/icon.png',
      'https://instance-data/icon.png',
      'https://instance-data.example.com/icon.png',
      'https://metadata/icon.png',
      'https://intranet/icon.png',
    ]) {
      expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
    }
    // As a nested proxy target and as a favicon inner target, too.
    const nested = `https://openrouter.ai/api/frontend/v1/image-proxy?url=${encodeURIComponent(
      'https://metadata.google/computeMetadata/v1/'
    )}`;
    expect(vendorLogoCandidates('new-lab', { newlab: nested })).toEqual([]);
    expect(
      vendorLogoCandidates('new-lab', {
        newlab: 'https://t0.gstatic.com/faviconV2?url=https://metadata.google/&size=128',
      })
    ).toEqual([]);
  });

  it('rejects empty-label respellings of denied hosts', () => {
    // A resolver treating stray dots as root-relative FQDN markers reads
    // each of these as the denied host in the existing single-label /
    // metadata test, even though every label check misses the respelling.
    for (const bad of [
      'https://.metadata.google/icon.png',
      'https://metadata..google/icon.png',
      'https://.localhost/icon.png',
      'https://localhost../icon.png',
      'https://foo.local../icon.png',
      'https://svc.internal../icon.png',
      'https://.instance-data.example.com/icon.png',
      'https://newlab..ai/icon.png',
    ]) {
      expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
    }
    // A single legal trailing dot is not an empty label: still accepted.
    expect(
      vendorLogoCandidates('new-lab', { newlab: 'https://newlab.ai./icon.png' }, 'provider')
    ).not.toEqual([]);
  });

  it('validates the nested target of an image-proxy URL', () => {
    const evilInner = encodeURIComponent('http://169.254.169.254/latest/meta-data');
    expect(
      vendorLogoCandidates('new-lab', {
        newlab: `https://openrouter.ai/api/frontend/v1/image-proxy?url=${evilInner}`,
      })
    ).toEqual([]);
    const gstaticInner = encodeURIComponent(
      'https://t0.gstatic.com/faviconV2?url=https://newlab.ai&size=256'
    );
    const [candidate] = vendorLogoCandidates('new-lab', {
      newlab: `https://openrouter.ai/api/frontend/v1/image-proxy?url=${gstaticInner}`,
    });
    expect(candidate).toContain('image-proxy?url=');
    expect(decodeURIComponent(candidate!.split('url=')[1]!)).toContain('size=128');
  });
});

describe('malformed icon URLs under RN URL semantics', () => {
  // Node's URL tolerates malformed %-escapes in search params and replaces
  // lone surrogates with U+FFFD, so neither throw below can happen in Jest
  // unaided. On native both throw `URIError`: RN's `URLSearchParams`
  // decodeURIComponent's every pair up front, and its `encodeURIComponent`
  // rejects a lone surrogate the record sanitiser let through. The stubs
  // reintroduce each throw at the same boundary production touches, and
  // the contract asserted is the module's own: a malformed record yields
  // no candidate (falling back to the other source / initials), never a
  // throw out of the render-path `vendorLogoCandidates` call.
  it('falls back when searchParams decoding throws URIError on a lone-% proxy URL', () => {
    const badProxy =
      'https://openrouter.ai/api/frontend/v1/image-proxy?url=https://example.com/icon.png%';
    const spy = jest.spyOn(URLSearchParams.prototype, 'get').mockImplementation(() => {
      throw new URIError('URI malformed');
    });
    try {
      expect(() => vendorLogoCandidates('new-lab', { newlab: badProxy }, 'provider')).not.toThrow();
      expect(vendorLogoCandidates('new-lab', { newlab: badProxy }, 'provider')).toEqual([]);
      // A throwing live-list URL falls back to the static table.
      expect(vendorLogoCandidates('anthropic', { anthropic: badProxy }, 'provider')).toEqual([
        'https://openrouter.ai/images/icons/Anthropic.svg',
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('falls back when encodeURIComponent throws URIError on a lone-surrogate icon URL', () => {
    const bad = `https://cdn.example.com/${String.fromCharCode(0xd800)}.png`;
    const realEncode = globalThis.encodeURIComponent;
    globalThis.encodeURIComponent = ((value: string) => {
      if (value.includes('cdn.example.com')) throw new URIError('URI malformed');
      return realEncode(value);
    }) as typeof encodeURIComponent;
    try {
      expect(() => vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).not.toThrow();
      expect(vendorLogoCandidates('new-lab', { newlab: bad }, 'provider')).toEqual([]);
      expect(vendorLogoCandidates('anthropic', { anthropic: bad }, 'provider')).toEqual([
        'https://openrouter.ai/images/icons/Anthropic.svg',
      ]);
    } finally {
      globalThis.encodeURIComponent = realEncode;
    }
  });

  it('falls back to the live list when the static source itself throws', () => {
    // `voyageai` resolves through the static table's site source, whose
    // proxied-favicon encoding throws under this stub; the live-list
    // candidate (whose encoding does not touch the stubbed marker) must
    // still be offered.
    const realEncode = globalThis.encodeURIComponent;
    globalThis.encodeURIComponent = ((value: string) => {
      if (value.includes('faviconV2')) throw new URIError('URI malformed');
      return realEncode(value);
    }) as typeof encodeURIComponent;
    try {
      const candidates = vendorLogoCandidates(
        'voyageai',
        { voyageai: 'https://cdn.example.com/icon.png' },
        'author'
      );
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toContain('/image-proxy?url=');
    } finally {
      globalThis.encodeURIComponent = realEncode;
    }
  });
});

describe('prototype-chain safety', () => {
  it("returns no candidates for 'constructor' instead of throwing", () => {
    expect(() => vendorLogoCandidates('constructor', {})).not.toThrow();
    expect(vendorLogoCandidates('constructor', {})).toEqual([]);
    expect(vendorLogoCandidates('__proto__', {})).toEqual([]);
  });

  it('records a provider whose slug is constructor', () => {
    const map = buildProviderIconMap([
      { slug: 'constructor', icon: { url: '/images/icons/C.svg' } },
    ]);
    expect(Object.hasOwn(map, 'constructor')).toBe(true);
    expect(map['constructor']).toBe('/images/icons/C.svg');
    expect(vendorLogoCandidates('constructor', map)).toEqual([
      'https://openrouter.ai/images/icons/C.svg',
    ]);
  });

  it('lets a slug win over a colliding display name from another provider', () => {
    const map = buildProviderIconMap([
      { slug: 'reseller-x', displayName: 'xAI', icon: { url: '/images/icons/Reseller.svg' } },
      { slug: 'xai', displayName: 'xAI Inc', icon: { url: '/images/icons/XAI.svg' } },
    ]);
    expect(map['xai']).toBe('/images/icons/XAI.svg');
  });
});

describe('loaded-mark cache and clearVendorLogoCaches', () => {
  it('records loaded URIs, refreshes recency, evicts on error, and caps FIFO', () => {
    clearVendorLogoCaches();
    markLoaded('https://openrouter.ai/images/icons/A.svg');
    expect(LOADED_URIS.has('https://openrouter.ai/images/icons/A.svg')).toBe(true);
    evictLoaded('https://openrouter.ai/images/icons/A.svg');
    expect(LOADED_URIS.has('https://openrouter.ai/images/icons/A.svg')).toBe(false);

    // Bounded at 200, oldest evicted first; re-marking refreshes recency.
    for (let i = 0; i < 200; i += 1) markLoaded(`https://example.com/icon-${i}.svg`);
    markLoaded('https://example.com/icon-0.svg');
    markLoaded('https://example.com/icon-200.svg');
    expect(LOADED_URIS.size).toBe(200);
    expect(LOADED_URIS.has('https://example.com/icon-0.svg')).toBe(true);
    expect(LOADED_URIS.has('https://example.com/icon-1.svg')).toBe(false);
    expect(LOADED_URIS.has('https://example.com/icon-200.svg')).toBe(true);
  });

  it('empties every logo memo in one clear and bumps the loaded epoch', () => {
    markLoaded('https://openrouter.ai/images/icons/B.svg');
    const providers = [{ slug: 'clear-lab', icon: { url: '/images/icons/Clear.svg' } }];
    const icons = buildProviderIconMap(providers);
    expect(buildProviderIconMap(providers)).toBe(icons);
    const candidates = vendorLogoCandidates('clear-lab', icons);
    expect(vendorLogoCandidates('clear-lab', icons)).toBe(candidates);

    const epochBefore = loadedEpoch();
    clearVendorLogoCaches();

    expect(LOADED_URIS.size).toBe(0);
    expect(loadedEpoch()).toBe(epochBefore + 1);
    // The provider-icon memo is dropped: the same array identity rebuilds a
    // fresh (equal) map instead of handing back the pre-clear one.
    const rebuilt = buildProviderIconMap(providers);
    expect(rebuilt).not.toBe(icons);
    expect(rebuilt).toEqual(icons);
    // The candidate memo is dropped with it: even the *same* icons identity
    // recomputes a fresh candidate list instead of returning the cached one.
    const freshCandidates = vendorLogoCandidates('clear-lab', icons);
    expect(freshCandidates).not.toBe(candidates);
    expect(freshCandidates).toEqual(candidates);
  });
});
