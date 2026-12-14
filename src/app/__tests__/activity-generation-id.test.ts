/**
 * `extractGenerationId` wrapped-paste joining must never glue a
 * credential onto a `gen-…` fragment: the glued candidate would retain
 * the secret in the lookup field and send it as the `?id=` query, and it
 * would not trip the anchored `looksLikeCredential` shape afterwards
 * because joining destroys the non-id boundary before `sk-`. The segment
 * test alone is bypassable — hyphen-led continuations defeat its boundary
 * and a credential wrapped inside its first 8 tail characters defeats its
 * tail bound — so the guard is wrap-aware (buffer + segment, any tail
 * length), the whitespace-strip path is truncated at the credential tail,
 * and a single glued token is truncated on return. `looksLikeCredential`
 * also flags the glued forms, so the field's store path refuses them.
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

  it('still joins legitimate continuations that merely start with sk-/v-like letters', () => {
    expect(extractGenerationId('gen-ab\nsky123xyz')).toBe('gen-absky123xyz');
    expect(extractGenerationId('gen-ab\nvapor1234')).toBe('gen-abvapor1234');
    expect(extractGenerationId('gen-ab\nsilver123')).toBe('gen-absilver123');
  });
});

describe('extractGenerationId: hyphen-led and split credential continuations', () => {
  it('stops before a hyphen-led credential continuation', () => {
    const extracted = extractGenerationId(`gen-ab\n-${SECRET}`);

    expect(extracted).toBe('gen-ab');
    expect(extracted).not.toContain(SECRET);
  });

  it('stops before an underscore-led credential continuation', () => {
    expect(extractGenerationId(`gen-ab\n_${SECRET}`)).toBe('gen-ab');
  });

  it('stops before a hyphen-led bare v1-… continuation', () => {
    expect(extractGenerationId('gen-ab\n-v1-abcdef123456')).toBe('gen-ab');
  });

  it('stops before a credential wrapped inside its first 8 tail characters', () => {
    // `sk-` alone has no 8-char tail, so the old {8,} segment test glued
    // it — and the `or-v1-…` line after it — onto the fragment.
    expect(extractGenerationId(`gen-ab\nsk-\nor-v1-${'a'.repeat(64)}`)).toBe('gen-ab');
    expect(extractGenerationId(`gen-ab\nsk-or-v1-aaaa\n${'a'.repeat(60)}`)).toBe('gen-ab');
  });

  it('stops before a credential split inside the sk-or-v1- prefix itself', () => {
    expect(extractGenerationId(`gen-ab\nsk-or\n-v1-${'a'.repeat(64)}`)).toBe('gen-ab');
    expect(extractGenerationId(`gen-ab\ns\nk-or-v1-${'a'.repeat(64)}`)).toBe('gen-ab');
    expect(extractGenerationId(`gen-ab\nsk\n-or-v1-${'a'.repeat(64)}`)).toBe('gen-ab');
  });

  it('stops before a short-tail credential continuation (any tail length)', () => {
    expect(extractGenerationId('gen-ab\nsk-abc123')).toBe('gen-ab');
    expect(extractGenerationId('gen-ab\nv1-abc')).toBe('gen-ab');
    expect(extractGenerationId('gen-ab\nsk-')).toBe('gen-ab');
  });
});

describe('extractGenerationId: whitespace-strip path', () => {
  it('does not glue a credential rejoined by stripping all whitespace', () => {
    // No anchored raw match (`g` split from `en-…`), so extraction strips
    // every newline: the secret rejoins the fragment unless the stripped
    // candidate is truncated at the credential tail.
    const extracted = extractGenerationId(`g\nen-ab\n${SECRET}`);

    expect(extracted).toBe('gen-ab');
    expect(extracted).not.toContain(SECRET);
  });

  it('does not glue a line-split credential rejoined by the strip', () => {
    expect(extractGenerationId(`g\nen-ab\nsk-\nor-v1-${'a'.repeat(64)}`)).toBe('gen-ab');
    expect(extractGenerationId('ge\nn-ab\nsk-abc12345678')).toBe('gen-ab');
  });

  it('still joins an ordinary wrapped id on the strip path', () => {
    expect(extractGenerationId('g\nen-ab\ncd123xyz')).toBe('gen-abcd123xyz');
  });
});

describe('extractGenerationId: single glued token', () => {
  it('truncates a separator-glued token instead of storing it verbatim', () => {
    const extracted = extractGenerationId(`gen-ab-${SECRET}`);

    expect(extracted).toBe('gen-ab');
    expect(extracted).not.toContain(SECRET);
  });

  it('truncates a no-separator glued token', () => {
    expect(extractGenerationId(`gen-ab${SECRET}`)).toBe('gen-ab');
  });

  it('returns null when the credential tail starts right after gen-', () => {
    expect(extractGenerationId(`gen-${SECRET}`)).toBeNull();
  });
});

describe('looksLikeCredential (segment-anchored)', () => {
  it('recognises the credential shapes at the start of a segment', () => {
    expect(looksLikeCredential(SECRET)).toBe(true);
    expect(looksLikeCredential('sk-abcdef123456')).toBe(true);
    expect(looksLikeCredential('v1-abcdef123456')).toBe(true);
  });

  it('does not flag an ordinary id fragment', () => {
    expect(looksLikeCredential('cd123xyz')).toBe(false);
    expect(looksLikeCredential('gen-abcd123xyz')).toBe(false);
    expect(looksLikeCredential('gen-silver123')).toBe(false);
  });

  it('flags glued candidates (the belt-and-braces store/submit refuse)', () => {
    // Joining destroys the non-id boundary the anchored shape needs, so
    // the glued forms are matched boundary-free: separator-glued, the
    // /[-_]sk-or-v1-…{8,}/ form, and no-separator joins alike. This is
    // what makes the field's store path clear a glued paste instead of
    // retaining it verbatim via the extracted===text fallthrough.
    expect(looksLikeCredential(`gen-ab-${SECRET}`)).toBe(true);
    expect(looksLikeCredential(`gen-ab${SECRET}`)).toBe(true);
    expect(looksLikeCredential(`-${SECRET}`)).toBe(true);
    expect(looksLikeCredential('gen-ab-sk-abcdefgh1234')).toBe(true);
    expect(looksLikeCredential('gen-ab-v1-abcdefgh1234')).toBe(true);
  });
});
