/**
 * Cross-tab wipe helper (`../crossTabWipe`) — the coordination that lets a
 * wipe/disconnect in one web tab reach a second live tab. The sentinel is
 * timestamp-only; the broadcast also carries which event it was (`kind`).
 *
 * The contract under test: publish stamps the `localStorage` sentinel and
 * posts on the channel; subscribe delivers validated messages from *other*
 * tabs only; a session that connected after the wipe's timestamp is immune
 * (the stale-sentinel rule), and each wipe is handled exactly once however
 * many channels deliver it. Off web everything no-ops and writes nothing.
 */

import { Platform } from 'react-native';

import {
  CROSS_TAB_WIPE_CHANNEL,
  CROSS_TAB_WIPE_STORAGE_KEY,
  clearCrossTabWipeSentinel,
  crossTabWipeIsNewerThanSession,
  markCrossTabSessionConnected,
  markCrossTabWipeHandled,
  publishCrossTabWipe,
  readCrossTabWipeSentinel,
  resetCrossTabWipeForTests,
  subscribeCrossTabWipe,
} from '../crossTabWipe';

type Listener = (event: { data: unknown }) => void;

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];

  readonly name: string;
  listeners = new Set<Listener>();
  onmessage: Listener | null = null;
  closed = false;
  posted: unknown[] = [];

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.push(this);
  }

  addEventListener(type: string, callback: Listener): void {
    if (type === 'message') this.listeners.add(callback);
  }

  removeEventListener(type: string, callback: Listener): void {
    if (type === 'message') this.listeners.delete(callback);
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
    for (const instance of FakeBroadcastChannel.instances) {
      if (instance === this || instance.closed || instance.name !== this.name) continue;
      instance.listeners.forEach((callback) => callback({ data: message }));
      instance.onmessage?.({ data: message });
    }
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }
}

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
    const subscriber = FakeBroadcastChannel.instances.find(
      (instance) =>
        instance.name === CROSS_TAB_WIPE_CHANNEL && !instance.closed && instance !== undefined
    );
    // Post from a peer tab instance so delivery reaches the subscriber only.
    const peer = new FakeBroadcastChannel(CROSS_TAB_WIPE_CHANNEL);
    peer.postMessage(data);
    void subscriber;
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
    // The sentinel stays a bare timestamp even for a wipe — receivers on
    // that channel get no kind and must not guess one.
    expect(storage.map.get(CROSS_TAB_WIPE_STORAGE_KEY)).toBe('1700000000100');

    const onWipe = jest.fn();
    unsubscribe = subscribeCrossTabWipe(onWipe);
    deliverToSubscribers({ type: 'or.credential-wiped', at: 5000, kind: 'wipe', source: 'tab-a' });
    // A pre-kind publisher's message, and an unknown kind, both read as the
    // conservative 'disconnect': receipt must never clear the public
    // catalog on an ambiguous signal.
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
    // Mirror _layout.handleCrossTabWipe: receipt is gated on
    // markCrossTabWipeHandled. A clock excursion in the publishing tab
    // (device clock set ahead, corrected afterwards) must not be recorded
    // as lastHandledWipeAt — otherwise the next genuine wipe, stamped
    // with the corrected real now, fails `at <= lastHandledWipeAt` and is
    // silently ignored until reload.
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
    // Same-device tabs share one clock, so a genuine stamp can only be
    // momentarily ahead; the bound allows generous headroom (pinned here
    // with slack on both sides so the case is not timing-flaky).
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
    // Tab A wipes at t=3000. A sibling that connected at t=2000 and froze
    // (missing the broadcast) must still find the sentinel at thaw...
    publishCrossTabWipe(3000);
    markCrossTabSessionConnected(2000);
    expect(crossTabWipeIsNewerThanSession(3000)).toBe(true);

    // ...even after another tab reconnects at t=4000: the reconnect
    // advances only its own baseline (making the sentinel stale *for it*),
    // never deletes the durable fallback other tabs rely on. Deleting it
    // stranded the frozen tab: its sweep read "no wipe", re-verified, and
    // resurrected the account after a successful Delete-all.
    markCrossTabSessionConnected(4000);
    expect(readCrossTabWipeSentinel()).toBe(3000);
    expect(storage.map.get(CROSS_TAB_WIPE_STORAGE_KEY)).toBe('3000');
    expect(crossTabWipeIsNewerThanSession(3000)).toBe(false);

    // The explicit remover still works for callers that deliberately clear.
    clearCrossTabWipeSentinel();
    expect(readCrossTabWipeSentinel()).toBeNull();
    expect(storage.map.has(CROSS_TAB_WIPE_STORAGE_KEY)).toBe(false);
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
