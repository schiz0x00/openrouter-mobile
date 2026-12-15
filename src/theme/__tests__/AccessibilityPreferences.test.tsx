/**
 * The provider's two OS reads. Reduce Motion seeds `true` optimistically,
 * so a hung read must settle `false` at `BOOT_DEADLINE_MS` (a late answer
 * still lands). Bold Text settles `true`, follows `boldTextChanged` live,
 * and settles `false` (never crashes) where the native manager is missing.
 * Mocks are installed BEFORE `resetAccessibilityPreferencesForTests()`.
 */

import { act, render } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Text } from 'react-native';

import {
  BOOT_DEADLINE_MS,
  resetAccessibilityPreferencesForTests,
  ThemeGate,
  ThemeProvider,
  useBoldText,
  useReduceMotion,
} from '../ThemeProvider';

type AccessibilityHandler = (enabled: boolean) => void;

const handlers = new Map<string, AccessibilityHandler[]>();

function captureAccessibilityEvents(): void {
  handlers.clear();
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation(((
    type: string,
    handler: AccessibilityHandler
  ) => {
    const list = handlers.get(type) ?? [];
    list.push(handler);
    handlers.set(type, list);
    return { remove: jest.fn() };
  }) as never);
}

function fireAccessibilityEvent(type: string, enabled: boolean): void {
  for (const handler of handlers.get(type) ?? []) handler(enabled);
}

function ReduceMotionProbe() {
  const reduceMotion = useReduceMotion();
  return <Text testID="reduce-motion">{String(reduceMotion)}</Text>;
}

function BoldTextProbe() {
  const boldText = useBoldText();
  return <Text testID="bold-text">{String(boldText)}</Text>;
}

function AccessibilityProbe() {
  return (
    <>
      <ReduceMotionProbe />
      <BoldTextProbe />
    </>
  );
}

function BoldGateHarness({ initiallyFocused }: { initiallyFocused: boolean }) {
  const [focused, setFocused] = React.useState(initiallyFocused);
  return (
    <>
      <Text testID="focus-bold" onPress={() => setFocused(true)} />
      <ThemeGate focused={focused}>
        <BoldTextProbe />
      </ThemeGate>
    </>
  );
}

async function flushTicks(count = 3): Promise<void> {
  for (let i = 0; i < count; i++) await act(async () => {});
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  // Re-arm resolving reads so no mock leaks into the next test.
  resetAccessibilityPreferencesForTests();
});

describe('reduce-motion boot deadline', () => {
  it('settles false at the deadline when the OS read hangs, then still applies a late answer', async () => {
    jest.useFakeTimers();
    let resolveRead!: (enabled: boolean) => void;
    const hung = new Promise<boolean>((resolve) => {
      resolveRead = resolve;
    });
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(hung);
    jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(false);
    captureAccessibilityEvents();
    resetAccessibilityPreferencesForTests();

    try {
      const r = await render(
        <ThemeProvider>
          <AccessibilityProbe />
        </ThemeProvider>
      );
      await flushTicks();
      const reduceMotionText = () => String(r.getByTestId('reduce-motion').props.children);

      // Unsettled: the optimistic seed holds.
      expect(reduceMotionText()).toBe('true');

      // The deadline settles the value itself.
      await act(async () => {
        jest.advanceTimersByTime(BOOT_DEADLINE_MS);
      });
      expect(reduceMotionText()).toBe('false');

      // A late OS answer still applies.
      await act(async () => {
        resolveRead(true);
      });
      await flushTicks();
      expect(reduceMotionText()).toBe('true');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('bold text', () => {
  it('reads the OS setting at boot and follows boldTextChanged live', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(true);
    captureAccessibilityEvents();
    resetAccessibilityPreferencesForTests();

    const r = await render(
      <ThemeProvider>
        <AccessibilityProbe />
      </ThemeProvider>
    );
    await flushTicks();
    const boldText = () => String(r.getByTestId('bold-text').props.children);
    expect(boldText()).toBe('true');
    expect((handlers.get('boldTextChanged') ?? []).length).toBeGreaterThan(0);

    await act(async () => {
      fireAccessibilityEvent('boldTextChanged', false);
    });
    expect(boldText()).toBe('false');

    await act(async () => {
      fireAccessibilityEvent('boldTextChanged', true);
    });
    expect(boldText()).toBe('true');
  });

  it('settles false without crashing when the native manager is missing (web)', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    // No native manager (web): the call throws synchronously, not a rejection.
    jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockImplementation(() => {
      throw new TypeError('NativeAccessibilityManagerIOS is not available');
    });
    captureAccessibilityEvents();
    resetAccessibilityPreferencesForTests();

    const r = await render(
      <ThemeProvider>
        <AccessibilityProbe />
      </ThemeProvider>
    );
    await flushTicks();
    expect(String(r.getByTestId('bold-text').props.children)).toBe('false');
    expect(String(r.getByTestId('reduce-motion').props.children)).toBe('false');
  });

  it('is held by ThemeGate while blurred and catches up on focus', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(false);
    captureAccessibilityEvents();
    resetAccessibilityPreferencesForTests();

    const r = await render(
      <ThemeProvider>
        <BoldGateHarness initiallyFocused={false} />
      </ThemeProvider>
    );
    await flushTicks();
    const boldText = () => String(r.getByTestId('bold-text').props.children);
    expect(boldText()).toBe('false');

    await act(async () => {
      fireAccessibilityEvent('boldTextChanged', true);
    });
    expect(boldText()).toBe('false');

    await act(async () => {
      r.getByTestId('focus-bold').props.onPress();
    });
    expect(boldText()).toBe('true');
  });
});
