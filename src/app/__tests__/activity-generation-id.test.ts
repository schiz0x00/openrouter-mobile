/**
 * `extractGenerationId` wrapped-paste joining must never glue a
 * credential-shaped continuation line onto a `gen-…` fragment: the glued
 * candidate would retain the secret in the lookup field and send it as the
 * `?id=` query, and it would not trip `looksLikeCredential` afterwards
 * because joining destroys the non-id boundary before `sk-`. The segment
 * itself (anchored at its own start) is the only reliable test.
 */

import { extractGenerationId, looksLikeCredential } from '../activity-generation-id';

const SECRET = `sk-or-v1-${'a'.repeat(64)}`;

describe('extractGenerationId: wrapped paste', () => {
  it('joins an ordinary wrapped id across a line break', () => {
    expect(extractGenerationId('gen-ab\ncd123xyz')).toBe('gen-abcd123xyz');
  });

  it('stops before a credential-shaped continuation line instead of gluing it', () => {
    const extracted = extractGenerationId(`gen-ab\n${SECRET}`);

    expect(extracted).toBe('gen-ab');
    expect(extracted).not.toContain('sk-or-v1');
    expect(extracted).not.toContain(SECRET);
  });

  it('stops before a bare v1-… continuation token', () => {
    expect(extractGenerationId('gen-ab\nv1-abcdef123456')).toBe('gen-ab');
  });

  it('keeps a legitimate continuation already joined, then stops at the credential line', () => {
    const extracted = extractGenerationId(`gen-ab\ncd123\n${SECRET}`);

    expect(extracted).toBe('gen-abcd123');
    expect(extracted).not.toContain(SECRET);
  });
});

describe('looksLikeCredential (segment-anchored)', () => {
  it('recognises the credential shapes at the start of a segment', () => {
    expect(looksLikeCredential(SECRET)).toBe(true);
    expect(looksLikeCredential('sk-abcdef123456')).toBe(true);
    expect(looksLikeCredential('v1-abcdef123456')).toBe(true);
  });

  it('does not flag an ordinary id fragment or a glued candidate', () => {
    expect(looksLikeCredential('cd123xyz')).toBe(false);
    // The boundary reason the segment-level check exists: once glued, the
    // credential shape no longer matches — `b` is an id character.
    expect(looksLikeCredential(`gen-ab${SECRET}`)).toBe(false);
  });
});
