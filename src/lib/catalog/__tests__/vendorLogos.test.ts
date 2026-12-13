import {
  buildProviderIconMap,
  normalizeVendor,
  vendorLogoCandidates,
  vendorLogoUrl,
} from '../vendorLogos';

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
