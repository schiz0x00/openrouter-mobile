/**
 * Cross-tab wipe helper: publish stamps a timestamp-only sentinel and posts
 * on the channel; subscribe delivers validated messages from other tabs only;
 * a session connected after the wipe is immune; each wipe is handled once.
 * Off web everything no-ops and writes nothing.
 */

import { Platform } from 'react-native';

import {
  CROSS_TAB_WIPE_CHANNEL,
  CROSS_TAB_WIPE_STORAGE_KEY,
  crossTabWipeIsNewerThanSession,
  markCrossTabSessionConnected,
  markCrossTabWipeHandled,
  publishCrossTabWipe,
  readCrossTabWipeSentinel,
  resetCrossTabWipeForTests,
  subscribeCrossTabWipe,
} from '../crossTabWipe';
import { FakeBroadcastChannel } from './crossTabWipeFakes';

interface FakeStorage {
  map: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function fakeStorage(): FakeStorage {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('crossTabWipe', () => {
  const platform = Platform as unknown as { OS: string };
  const globals = globalThis as unknown as Record<string, unknown>;
  let storage: FakeStorage;
  let windowListeners: Map<string, ((event: unknown) => void)[]>;
  let unsubscribe: (() => void) | null = null;

  function deliverToSubscribers(data: unknown): void {
    // Post from a peer tab instance so delivery reaches the subscriber only.
    new FakeBroadcastChannel(CROSS_TAB_WIPE_CHANNEL).postMessage(data);
  }

  beforeEach(() => {
    resetCrossTabWipeForTests();
    FakeBroadcastChannel.instances = [];
    storage = fakeStorage();
    windowListeners = new Map();
    platform.OS = 'web';
    globals.BroadcastChannel = FakeBroadcastChannel;
    globals.window = {
      localStorage: storage,
      addEventListener: (type: string, callback: (event: unknown) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(callback);
        windowListeners.set(type, list);
      },
      removeEventListener: jest.fn(),
    };
  });

  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
    resetCrossTabWipeForTests();
    platform.OS = 'ios';
    delete globals.BroadcastChannel;
  });

  it('publish writes only a timestamp sentinel and posts the same timestamp', () => {
    const at = publishCrossTabWipe(1_700_000_000_000);
    expect(at).toBe(1_700_000_000_000);
    expect(storage.map.get(CROSS_TAB_WIPE_STORAGE_KEY)).toBe('1700000000000');
    expect(readCrossTabWipeSentinel()).toBe(1_700_000_000_000);
    // Exactly one stored value, and it is a timestamp — never key material.
    expect([...storage.map.values()]).toEqual(['1700000000000']);
    const publisher = FakeBroadcastChannel.instances[0];
    expect(publisher?.posted).toEqual([
      expect.objectContaining({
        type: 'or.credential-wiped',
        at: 1_700_000_000_000,
        kind: 'disconnect',
      }),
    ]);
    expect(publisher?.closed).toBe(true);
  });

  it('threads the wipe kind over the broadcast and defaults legacy messages to disconnect', () => {
    publishCrossTabWipe(1_700_000_000_100, 'wipe');
    const publisher = FakeBroadcastChannel.instances[0];
    expect(publisher?.posted).toEqual([
      expect.objectContaining({
        type: 'or.credential-wiped',
        at: 1_700_000_000_100,
        kind: 'wipe',
      }),
    ]);
    // The sentinel stays a bare timestamp even for a wipe.
    expect(storage.map.get(CROSS_TAB_WIPE_STORAGE_KEY)).toBe('1700000000100');

    const onWipe = jest.fn();
    unsubscribe = subscribeCrossTabWipe(onWipe);
    deliverToSubscribers({ type: 'or.credential-wiped', at: 5000, kind: 'wipe', source: 'tab-a' });
    // Missing/unknown kind reads as the conservative 'disconnect'.
    deliverToSubscribers({ type: 'or.credential-wiped', at: 6000, source: 'tab-a' });
    deliverToSubscribers({ type: 'or.credential-wiped', at: 7000, kind: 'bogus', source: 'tab-a' });
    expect(onWipe).toHaveBeenCalledWith(5000, 'wipe');
    expect(onWipe).toHaveBeenCalledWith(6000, 'disconnect');
    expect(onWipe).toHaveBeenCalledWith(7000, 'disconnect');
  });

  it('delivers another tab’s broadcast wipe, and ignores malformed or own-source messages', () => {
    const onWipe = jest.fn();
    unsubscribe = subscribeCrossTabWipe(onWipe);

    deliverToSubscribers({ type: 'or.credential-wiped', at: 5000, source: 'tab-a' });
    expect(onWipe).toHaveBeenCalledTimes(1);
    expect(onWipe).toHaveBeenCalledWith(5000, 'disconnect');

    // Wrong type, non-numeric timestamp, and non-object payloads never land.
    deliverToSubscribers({ type: 'something-else', at: 6000, source: 'tab-a' });
    deliverToSubscribers({ type: 'or.credential-wiped', at: '6000', source: 'tab-a' });
    deliverToSubscribers(null);
    deliverToSubscribers('wipe');
    expect(onWipe).toHaveBeenCalledTimes(1);

    // Unsubscribe closes the channel: later peer posts reach nobody.
    unsubscribe();
    unsubscribe = null;
    deliverToSubscribers({ type: 'or.credential-wiped', at: 7000, source: 'tab-a' });
    expect(onWipe).toHaveBeenCalledTimes(1);
  });

  it('delivers the sentinel through the window storage event', () => {
    const onWipe = jest.fn();
    unsubscribe = subscribeCrossTabWipe(onWipe);
    const callbacks = windowListeners.get('storage') ?? [];
    expect(callbacks.length).toBeGreaterThan(0);

    callbacks.forEach((callback) =>
      callback({ key: CROSS_TAB_WIPE_STORAGE_KEY, newValue: '4242' })
    );
    // The sentinel carries no kind, so its receipt reports 'disconnect'.
    expect(onWipe).toHaveBeenCalledWith(4242, 'disconnect');

    // Other keys and a cleared sentinel (null) are not wipes.
    onWipe.mockClear();
    callbacks.forEach((callback) => callback({ key: 'or.theme.v1', newValue: '1' }));
    callbacks.forEach((callback) => callback({ key: CROSS_TAB_WIPE_STORAGE_KEY, newValue: null }));
    expect(onWipe).not.toHaveBeenCalled();
  });

  it('ignores far-future broadcast/sentinel stamps so they cannot poison the handled high-water mark', () => {
    // Receipt is gated on markCrossTabWipeHandled, so a far-future stamp
    // must never be recorded — it would mute every later genuine wipe.
    const handled: number[] = [];
    unsubscribe = subscribeCrossTabWipe((at) => {
      if (markCrossTabWipeHandled(at)) handled.push(at);
    });

    const now = Date.now();
    // Far-future over both channels: a year-9999-class broadcast stamp and
    // a one-hour-ahead broadcast + sentinel.
    deliverToSubscribers({
      type: 'or.credential-wiped',
      at: now + 100 * 365 * 24 * 60 * 60 * 1000,
      source: 'tab-a',
    });
    deliverToSubscribers({ type: 'or.credential-wiped', at: now + 3_600_000, source: 'tab-a' });
    const callbacks = windowListeners.get('storage') ?? [];
    callbacks.forEach((callback) =>
      callback({ key: CROSS_TAB_WIPE_STORAGE_KEY, newValue: String(now + 3_600_000) })
    );
    expect(handled).toEqual([]);
    // The sentinel read used by the foreground sweep rejects it too.
    storage.setItem(CROSS_TAB_WIPE_STORAGE_KEY, String(now + 3_600_000));
    expect(readCrossTabWipeSentinel()).toBeNull();

    // The subsequent genuine, real-time wipe is still handled.
    const realAt = Date.now();
    deliverToSubscribers({ type: 'or.credential-wiped', at: realAt, source: 'tab-a' });
    expect(handled).toEqual([realAt]);
  });

  it('still accepts a wipe stamped slightly ahead of this tab’s clock (within the skew bound)', () => {
    const onWipe = jest.fn();
    unsubscribe = subscribeCrossTabWipe(onWipe);
    const ahead = Date.now() + 60_000;
    deliverToSubscribers({ type: 'or.credential-wiped', at: ahead, source: 'tab-a' });
    expect(onWipe).toHaveBeenCalledWith(ahead, 'disconnect');
    const justBeyond = Date.now() + 301_000;
    deliverToSubscribers({ type: 'or.credential-wiped', at: justBeyond, source: 'tab-a' });
    expect(onWipe).toHaveBeenCalledTimes(1);
  });

  it('counts each wipe once, and only wipes newer than this session’s connection', () => {
    expect(markCrossTabWipeHandled(1000)).toBe(true);
    // The same wipe over the second channel (and a sweep re-check) is a no-op.
    expect(markCrossTabWipeHandled(1000)).toBe(false);
    expect(markCrossTabWipeHandled(999)).toBe(false);
    expect(markCrossTabWipeHandled(1001)).toBe(true);

    // Connected at t=2000: a t=1500 sentinel is stale for this session, a
    // t=2500 wipe is not.
    markCrossTabSessionConnected(2000);
    expect(crossTabWipeIsNewerThanSession(1500)).toBe(false);
    expect(crossTabWipeIsNewerThanSession(2500)).toBe(true);
  });

  it('leaves the sentinel in place when a session connects (baseline advance only), so a frozen sibling still sees it', () => {
    publishCrossTabWipe(3000);
    markCrossTabSessionConnected(2000);
    expect(crossTabWipeIsNewerThanSession(3000)).toBe(true);

    // A reconnect advances only its own baseline; the sentinel stays for
    // frozen siblings that missed the broadcast.
    markCrossTabSessionConnected(4000);
    expect(readCrossTabWipeSentinel()).toBe(3000);
    expect(storage.map.get(CROSS_TAB_WIPE_STORAGE_KEY)).toBe('3000');
    expect(crossTabWipeIsNewerThanSession(3000)).toBe(false);
  });

  it('no-ops entirely off web: no sentinel, no channel, no delivery', () => {
    platform.OS = 'android';
    publishCrossTabWipe(9000);
    expect(storage.map.size).toBe(0);
    expect(FakeBroadcastChannel.instances).toHaveLength(0);
    expect(readCrossTabWipeSentinel()).toBeNull();
    const onWipe = jest.fn();
    const off = subscribeCrossTabWipe(onWipe);
    off();
    expect(onWipe).not.toHaveBeenCalled();
    expect(windowListeners.get('storage') ?? []).toHaveLength(0);
  });
});
