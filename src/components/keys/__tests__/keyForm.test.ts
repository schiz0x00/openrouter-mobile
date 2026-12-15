/**
 * Shared key-form copy pins: `resetCaption` wording and the canonical
 * uncapped label, so the two key screens cannot drift apart.
 */

import { NO_SPEND_CAP_LABEL } from '../../../lib/format/numbers';
import {
  KEY_NAME_MAX_LENGTH,
  NAME_HINT,
  NAME_PLACEHOLDER,
  UNCAPPED_TERM,
  capKeyNameForSubmit,
  capMeterCaption,
  displayName,
  resetCaption,
} from '../keyForm';

describe('name field copy', () => {
  it('keeps the one placeholder/hint wording both screens render', () => {
    expect(NAME_PLACEHOLDER).toBe('What this key is for');
    expect(NAME_HINT).toBe('A short description of what this key is used for');
  });
});

describe('resetCaption', () => {
  it('states that a never-reset cap does not refill automatically', () => {
    expect(resetCaption('never')).toBe('The cap does not refill automatically.');
  });

  it('states what every offered cadence means', () => {
    expect(resetCaption('daily')).toBe('How often the cap refills to its full amount.');
    expect(resetCaption('weekly')).toBe('How often the cap refills to its full amount.');
    expect(resetCaption('monthly')).toBe('How often the cap refills to its full amount.');
  });
});

describe('uncapped wording', () => {
  it('keeps UNCAPPED_TERM identical to the canonical label', () => {
    expect(NO_SPEND_CAP_LABEL).toBe('No spend cap');
    expect(UNCAPPED_TERM).toBe(NO_SPEND_CAP_LABEL);
  });

  it('dashes a capped key whose spend was never reported instead of fabricating $0', () => {
    // No spend reported: dash, never fabricate $0.
    expect(capMeterCaption({ usage: null, limit: 50, limit_remaining: null })).toBe('— of $50.00');
  });

  it('returns the caption half, "Spend cap", for the defensive uncapped branch', () => {
    // Unreachable in the app (callers gate on capped); must not repeat the label.
    expect(capMeterCaption({ usage: 10, limit: null })).toBe('Spend cap');
  });
});

describe('displayName', () => {
  it('prefers the trimmed chosen name and falls back to the label', () => {
    expect(displayName({ name: '  Named  ', label: 'lbl' })).toBe('Named');
    expect(displayName({ name: ' ', label: 'lbl' })).toBe('lbl');
    expect(displayName({ name: null, label: 'lbl' })).toBe('lbl');
  });

  it('strips controls and BiDi characters from the label fallback', () => {
    // A legacy stored profile can reach the form unsanitised: the bidi
    // override must not survive into the rendered key name.
    expect(displayName({ name: null, label: '‮evil‬ key‏' })).toBe('evil key');
    expect(displayName({ name: null, label: 'a\u0001b\u007Fc\u009Fd﻿e' })).toBe('abcde');
  });

  it('falls back to "Unnamed key" when the label is nothing but controls', () => {
    expect(displayName({ name: null, label: '‎\u0001 ' })).toBe('Unnamed key');
  });

  it('preserves the null/undefined label fallback semantics', () => {
    expect(displayName({ name: null, label: null })).toBe('Unnamed key');
    expect(displayName({ name: ' ', label: null })).toBe('Unnamed key');
    expect(displayName({ name: null, label: undefined as unknown as null })).toBe('Unnamed key');
  });

  it('caps the label fallback at 256 code points without splitting a surrogate pair', () => {
    const result = displayName({ name: null, label: '😀'.repeat(300) });
    expect([...result]).toHaveLength(256);
    expect(result).toBe('😀'.repeat(256));
  });
});

describe('capKeyNameForSubmit', () => {
  const ASTRAL = '\u{1F600}';

  it('is the one 256-code-point submit cap both key screens share', () => {
    expect(KEY_NAME_MAX_LENGTH).toBe(256);
    // 255 ASCII + one astral char = 256 code points in 257 UTF-16 units:
    // a unit-based slice(0, 256) would split the pair into a lone surrogate.
    expect(capKeyNameForSubmit('a'.repeat(255) + ASTRAL)).toBe('a'.repeat(255) + ASTRAL);
    expect(capKeyNameForSubmit('a'.repeat(256) + ASTRAL)).toBe('a'.repeat(256));
    expect(capKeyNameForSubmit(ASTRAL.repeat(300))).toBe(ASTRAL.repeat(256));
  });

  it('drops unpaired surrogates instead of preserving them like the display cap', () => {
    // Lone surrogates (e.g. from platform maxLength) must not reach the
    // server, where JSON escaping would store them as U+FFFD.
    expect(capKeyNameForSubmit('ab\uD83Dcd')).toBe('abcd');
    expect(capKeyNameForSubmit('\uDE00x')).toBe('x');
    // A dropped surrogate does not count toward the cap.
    expect(capKeyNameForSubmit('\uDE00' + 'a'.repeat(256))).toBe('a'.repeat(256));
  });

  it('honours an explicit max without splitting a pair', () => {
    expect(capKeyNameForSubmit('abcdef', 3)).toBe('abc');
    expect(capKeyNameForSubmit(ASTRAL + ASTRAL, 1)).toBe(ASTRAL);
  });
});
