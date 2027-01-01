/**
 * Pins `Date` to Wednesday 7 January 2026, for tests whose result depends on
 * today's date. The 90D chart's weeks start on Thursday (they sit on the Unix
 * epoch grid), so on a Thursday the window ends on a week boundary and holds no
 * partial week. Date labels also add the year outside the current one.
 *
 * Only `Date` is faked: timers stay real so `waitFor`/`findBy` still poll and
 * time out. Call it before anything reads the clock, and restore with
 * `jest.useRealTimers()` in an `afterEach`.
 */
export function pinDateMidWeek(): void {
  jest.useFakeTimers({
    now: new Date('2026-01-07T12:00:00.000Z'),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}
