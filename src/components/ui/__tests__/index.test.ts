/**
 * The `components/ui` barrel is the public import path screens use —
 * `import { NoKeyState } from '../../components/ui'` — and `NO_KEY_HEADLINES`
 * belongs to that same States block. It was missing from the barrel, so the
 * one screen that needs the credential headlines had to deep-import them
 * from `components/ui/States` instead, bypassing the path every sibling
 * export goes through. Nothing failed: the deep import works, which is
 * exactly why the omission survived — there was no red test, just a quiet
 * inconsistency for the next screen to copy.
 *
 * The assertion that matters is identity, not equality: the barrel must
 * re-export the *same* object `States` defines, so the calm/invalid
 * headline wording has exactly one source no matter which import path a
 * screen takes.
 */

import { NO_KEY_HEADLINES as NO_KEY_HEADLINES_FROM_BARREL } from '@/components/ui';

import { NO_KEY_HEADLINES } from '../States';

describe('components/ui barrel', () => {
  it('re-exports NO_KEY_HEADLINES from States, like every other States export', () => {
    expect(NO_KEY_HEADLINES_FROM_BARREL).toBe(NO_KEY_HEADLINES);
    expect(NO_KEY_HEADLINES_FROM_BARREL).toEqual({
      disconnected: 'No account connected',
      invalid: 'That key was rejected',
    });
  });
});
