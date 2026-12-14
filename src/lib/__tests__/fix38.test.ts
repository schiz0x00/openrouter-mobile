/**
 * Hosted Terms §3.1 must not claim every App request is authenticated with
 * the user's credential: the public catalog reads (models, model endpoints,
 * providers) are made unauthenticated — the anonymous capability set exists
 * precisely for no-key browsing — and logo loads carry no `Authorization`
 * header. Privacy Policy §3 already states the carve-out correctly; these
 * pins keep §3.1 scoped to account requests in step with it (whitespace-
 * normalised like the other hosted-document pins in `legal.test.ts`, so a
 * prose rewrap cannot break — or silently weaken — them).
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as { readFileSync: (path: string, encoding: string) => string };
const nodePath = require('path') as { join: (...parts: string[]) => string };

describe('hosted terms of service §3.1 (app-store/terms-of-service.md)', () => {
  const terms = fs
    .readFileSync(nodePath.join(__dirname, '../../../app-store/terms-of-service.md'), 'utf8')
    .replace(/\s+/g, ' ');
  const section3 = (() => {
    const start = terms.indexOf('## 3.');
    const end = terms.indexOf('## 4.', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return terms.slice(start, end);
  })();

  it('scopes the authenticated-request claim to account requests', () => {
    expect(section3).toContain(
      "Every **account request** the App makes is a request **you** make, authenticated with **your** credential, against **OpenRouter's** servers."
    );
    expect(section3).not.toContain(
      'Every request the App makes is a request **you** make, authenticated with **your** credential'
    );
  });

  it('carves out logo requests and the unauthenticated public catalog reads, per Privacy Policy §3', () => {
    expect(section3).toContain(
      'Two kinds of request carry no key: logo requests, and the public catalog reads (models, model endpoints, providers), which are made unauthenticated.'
    );
  });
});
