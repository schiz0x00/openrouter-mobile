import {
  buildProviderIconMap,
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

describe('normalizeVendor', () => {
  it('folds the author slug, the provider name and the variant prefix together', () => {
    expect(normalizeVendor('aion-labs')).toBe('aionlabs');
    expect(normalizeVendor('AionLabs')).toBe('aionlabs');
    expect(normalizeVendor('~aion-labs')).toBe('aionlabs');
    expect(normalizeVendor('  Meta-Llama ')).toBe('metallama');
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

  it('rewrites the first-party faviconV2 size to 128', () => {
    const icons = {
      newlab: 'https://openrouter.ai/faviconV2?url=https://newlab.ai&size=256',
    };
    expect(vendorLogoCandidates('new-lab', icons)[0]).toContain('size=128');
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
