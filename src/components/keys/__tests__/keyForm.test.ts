/**
 * Shared key-form copy pins.
 *
 * `resetCaption` is the one refill explanation both key screens render (the
 * Keys tab's create sheet, the detail screen's edit form and that screen's
 * cap-amount hint): two inline copies of it had already drifted once, so the
 * wording is pinned here in the module that owns it. The uncapped-label pin
 * guards the consolidation the same way — `UNCAPPED_TERM` must stay the
 * canonical `NO_SPEND_CAP_LABEL` from `lib/format/numbers`, never a second
 * literal that can drift from the meter's statement.
 */

import { NO_SPEND_CAP_LABEL } from '../../../lib/format/numbers';
import { UNCAPPED_TERM, capMeterCaption, resetCaption } from '../keyForm';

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

  it('returns the caption half, "Spend cap", for the defensive uncapped branch', () => {
    // Both callers gate on capped, so this is unreachable in the app; the
    // caption paired with a no-limit meter value must not repeat the
    // "No spend cap" statement the value line already makes.
    expect(capMeterCaption({ usage: 10, limit: null })).toBe('Spend cap');
  });
});
