/**
 * The in-app privacy summary (`DATA_SUMMARY`) is shown in Settings when no
 * hosted privacy policy is configured, so every sentence in it has to be
 * true of the built app — including where lab logos come from. These tests
 * pin the logo disclosure so a future edit cannot quietly restore the old
 * "requests only to openrouter.ai" claim, which was false: favicons are
 * retrieved from Google's favicon service through OpenRouter's image-proxy
 * (see `src/lib/catalog/vendorLogos.ts`).
 */

import { DATA_SUMMARY } from '../legal';

describe('DATA_SUMMARY', () => {
  it('names the logo hosts instead of claiming openrouter.ai is the only destination', () => {
    expect(DATA_SUMMARY).toContain('openrouter.ai');
    expect(DATA_SUMMARY).toContain('image-proxy');
    expect(DATA_SUMMARY).toContain('t0.gstatic.com');
    expect(DATA_SUMMARY).toContain('faviconV2');
    expect(DATA_SUMMARY).not.toContain('requests only to openrouter.ai');
    expect(DATA_SUMMARY).not.toContain('makes requests only');
  });

  it('states that no account data or API key is sent to a logo host', () => {
    expect(DATA_SUMMARY).toContain('No account data or API key is sent to a logo host');
    expect(DATA_SUMMARY).toContain('never on logo requests');
    expect(DATA_SUMMARY).toContain('using only a lab’s public homepage URL');
  });
});
