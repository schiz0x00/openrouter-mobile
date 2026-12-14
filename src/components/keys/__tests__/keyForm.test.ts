/**
 * Shared key-form copy pins.
 *
 * `resetCaption` is the one refill explanation both key screens render (the
 * Keys tab's create sheet and the detail screen's edit form): two inline
 * copies of it had already drifted once, so the
 * wording is pinned here in the module that owns it. The uncapped-label pin
 * guards the consolidation the same way — `UNCAPPED_TERM` must stay the
 * canonical `NO_SPEND_CAP_LABEL` from `lib/format/numbers`, never a second
 * literal that can drift from the meter's statement.
 */

import { NO_SPEND_CAP_LABEL } from '../../../lib/format/numbers';
import {
  NAME_HINT,
  NAME_PLACEHOLDER,
  UNCAPPED_TERM,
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
    // Compact `formatMoney`: a capped key with `usage` and `limit_remaining`
    // both unreported has no numerator — `formatMoney(null)` is the em dash,
    // where a coerced usage of 0 would read "$0.00 of $50.00".
    expect(capMeterCaption({ usage: null, limit: 50, limit_remaining: null })).toBe('— of $50.00');
  });

  it('returns the caption half, "Spend cap", for the defensive uncapped branch', () => {
    // Both callers gate on capped, so this is unreachable in the app; the
    // caption paired with a no-limit meter value must not repeat the
    // "No spend cap" statement the value line already makes.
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
