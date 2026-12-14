/**
 * Cross-tab credential wipe propagation (web only).
 *
 * On web the secret lives only in this tab's JS memory — the vault refuses
 * `localStorage` — so every wipe mechanism in the app (the process-lifetime
 * write suppression, the query-cache clear, the keychain clear) is
 * process-local by construction. A second live tab therefore kept
 * authenticating with a key another tab had just deleted: its foreground
 * sweep re-verified happily (the server still accepts a locally-wiped key),
 * showed the full account again after the user was told "Deleted", and could
 * re-persist wiped storage (a >1h-stale credential-profile mirror, a theme
 * toggle) behind the wipe's back. The bfcache `pageshow` reload in
 * `_layout.tsx` covers a frozen same-context tab, never a second live one.
 *
 * Two channels, both carrying *only a timestamp* (plus, on the broadcast
 * channel only, which of the two events it was — see `CrossTabWipeKind`) —
 * never a secret, never account data:
 *
 *  1. `BroadcastChannel` (`or.credential.wipe.v1`) — the immediate signal:
 *     other live tabs disconnect the moment a wipe/disconnect lands here.
 *  2. A `localStorage` sentinel (`or.credentialWipe.v1`, epoch-ms string) —
 *     the fallback for browsers without `BroadcastChannel`, for a tab that
 *     was frozen when the message was posted, and for the foreground sweep
 *     re-check in `_layout.tsx` before it re-verifies. The `'storage'` event
 *     fires in other tabs when the sentinel is written.
 *
 * Staleness is handled by the session baseline alone: a tab records when
 * *its own* session last became connected (`markCrossTabSessionConnected`),
 * so a sentinel left behind by an earlier wipe cannot disconnect a session
 * that connected after it. The sentinel is deliberately NOT deleted when a
 * session connects: it is the durable fallback for a sibling tab that was
 * frozen (missed broadcast/storage event) while another tab wiped *and*
 * reconnected — deleting it on that reconnect would strand the frozen tab,
 * whose thaw sweep would read "no wipe", re-verify against the server (it
 * still accepts the locally-wiped key), and resurrect the full account
 * after a successful Delete-all. The timestamp-only sentinel therefore
 * persists until the next wipe overwrites it; the baseline + handled
 * checks above are what keep it stale-proof for every newer session. A
 * wipe only counts for a tab when its timestamp is newer than that tab's
 * connected-at time (and newer than the last wipe that tab already handled
 * — the same wipe arrives over both channels, and a wipe + its follow-up
 * disconnect publish twice).
 *
 * Native platforms have no second tab and no `localStorage` to write: every
 * entry point no-ops off web, keyed on `Platform.OS` at call time.
 */

import { Platform } from 'react-native';

export const CROSS_TAB_WIPE_CHANNEL = 'or.credential.wipe.v1';

/** The `localStorage` sentinel key. Its value is an epoch-ms timestamp, nothing else. */
export const CROSS_TAB_WIPE_STORAGE_KEY = 'or.credentialWipe.v1';

const MESSAGE_TYPE = 'or.credential-wiped';

/**
 * Which credential-dropping event a cross-tab message announces.
 *
 * `'wipe'` is the Delete-all-local-data path (`clearAllLocalData` claiming
 * its generation): the publishing tab deleted the shared storage *and* the
 * public query-cache files, so a receiving tab must also suppress its own
 * public-cache persist and delete its bucket files — otherwise its next
 * public refetch quietly resurrects the files the wipe just deleted
 * (public data only, but the wipe reported them gone). `'disconnect'` is
 * the plain Disconnect button: the wiping-side behaviour for disconnect
 * leaves the public catalog intact, and receiving tabs must match it, so
 * this kind never clears the catalog.
 *
 * The kind rides only on the `BroadcastChannel` message. The `localStorage`
 * sentinel stays a bare epoch-ms string (its format is pinned by readers
 * that predates kinds), so a sentinel-only receipt reports `'disconnect'`
 * — the conservative reading: an ambiguous receipt drops the credential
 * but never clears a catalog it cannot prove was wiped.
 */
export type CrossTabWipeKind = 'wipe' | 'disconnect';

interface CrossTabWipeMessage {
  type: typeof MESSAGE_TYPE;
  /** Epoch ms of the wipe/disconnect in the publishing tab. */
  at: number;
  /** Which event this was; absent/unknown from older tabs reads as `'disconnect'`. */
  kind: CrossTabWipeKind;
  /** Random per-tab id, so a tab can ignore its own messages if a transport echoes. */
  source: string;
}

function parseKind(raw: unknown): CrossTabWipeKind {
  return raw === 'wipe' ? 'wipe' : 'disconnect';
}

interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener?: (type: string, callback: (event: { data: unknown }) => void) => void;
  removeEventListener?: (type: string, callback: (event: { data: unknown }) => void) => void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface WindowLike {
  localStorage?: StorageLike | null;
  addEventListener?: (type: string, callback: (event: unknown) => void) => void;
  removeEventListener?: (type: string, callback: (event: unknown) => void) => void;
}

let ownSourceId: string | null = null;

function sourceId(): string {
  if (ownSourceId === null) {
    ownSourceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  return ownSourceId;
}

/** When this tab's own session last became connected; 0 = not yet this process. */
let sessionConnectedAt = 0;

/** The newest wipe timestamp this tab has already handled (both channels dedupe here). */
let lastHandledWipeAt = 0;

function isWeb(): boolean {
  return Platform.OS === 'web';
}

function windowLike(): WindowLike | null {
  try {
    const candidate = (globalThis as { window?: unknown }).window;
    return (candidate ?? null) as WindowLike | null;
  } catch {
    return null;
  }
}

function storageLike(): StorageLike | null {
  try {
    // Access itself can throw (blocked cookies/storage in some embeds).
    return windowLike()?.localStorage ?? null;
  } catch {
    return null;
  }
}

function broadcastChannelConstructor(): (new (name: string) => BroadcastChannelLike) | null {
  try {
    const ctor = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    return typeof ctor === 'function' ? (ctor as new (name: string) => BroadcastChannelLike) : null;
  } catch {
    return null;
  }
}

/**
 * How far a wipe timestamp may sit ahead of this tab's clock and still be
 * believed. Publishers stamp with their own `Date.now()` on the same
 * device, so a genuine wipe can be at most momentarily ahead (clock
 * resolution between the two tabs); five minutes is generous headroom for
 * that and nothing else. The bound is future-side only — old sentinels
 * must keep passing, because staleness is `sessionConnectedAt`'s job.
 *
 * Without it a far-future stamp (a clock excursion in the publishing tab,
 * corrected afterwards) becomes this tab's `lastHandledWipeAt` high-water
 * mark via `markCrossTabWipeHandled`, and every later genuine wipe —
 * stamped with the corrected, real now — then fails `at <=
 * lastHandledWipeAt` and is silently ignored until reload: this tab keeps
 * authenticating with a key another tab deleted, exactly the resurrection
 * this module exists to prevent. Both ingestion parsers run every
 * broadcast/sentinel timestamp through this check, so the poisoned value
 * never reaches the high-water mark.
 */
const MAX_FUTURE_WIPE_SKEW_MS = 300_000;

function isPlausibleWipeTimestamp(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= Date.now() + MAX_FUTURE_WIPE_SKEW_MS;
}

function parseTimestamp(raw: string | null): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return isPlausibleWipeTimestamp(value) ? value : null;
}

function parseWipeMessage(data: unknown): CrossTabWipeMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== MESSAGE_TYPE) return null;
  if (typeof record.at !== 'number' || !isPlausibleWipeTimestamp(record.at)) return null;
  if (typeof record.source !== 'string' || record.source === sourceId()) return null;
  return { type: MESSAGE_TYPE, at: record.at, kind: parseKind(record.kind), source: record.source };
}

/**
 * Broadcasts a wipe/disconnect to other tabs and writes the sentinel for
 * tabs the broadcast cannot reach. Returns the published timestamp (the
 * publish itself is best-effort: a tab with neither channel simply keeps
 * its old process-local behaviour).
 *
 * `kind` defaults to `'disconnect'`; the Delete-all path publishes
 * `'wipe'` so receiving tabs also clear their public query cache (see
 * `CrossTabWipeKind`). The sentinel carries only `at` either way.
 */
export function publishCrossTabWipe(
  at: number = Date.now(),
  kind: CrossTabWipeKind = 'disconnect'
): number {
  if (!isWeb()) return at;
  const Ctor = broadcastChannelConstructor();
  if (Ctor !== null) {
    try {
      const channel = new Ctor(CROSS_TAB_WIPE_CHANNEL);
      try {
        channel.postMessage({ type: MESSAGE_TYPE, at, kind, source: sourceId() });
      } finally {
        channel.close();
      }
    } catch {
      // Fall through to the sentinel below — it is the fallback, not a retry.
    }
  }
  try {
    storageLike()?.setItem(CROSS_TAB_WIPE_STORAGE_KEY, String(at));
  } catch {
    // Storage blocked: the broadcast (if any) already carried the signal.
  }
  return at;
}

/**
 * Removes the sentinel. Explicit callers only — never on session connect
 * (see the module header: a frozen sibling may still need it at thaw). The
 * sentinel normally persists until the next wipe overwrites it.
 */
export function clearCrossTabWipeSentinel(): void {
  try {
    storageLike()?.removeItem(CROSS_TAB_WIPE_STORAGE_KEY);
  } catch {
    // A blocked storage write/remove is never fatal to the session.
  }
}

/** The sentinel timestamp, or null when there is none (or this is not web). */
export function readCrossTabWipeSentinel(): number | null {
  if (!isWeb()) return null;
  try {
    return parseTimestamp(storageLike()?.getItem(CROSS_TAB_WIPE_STORAGE_KEY) ?? null);
  } catch {
    return null;
  }
}

/**
 * Records that this tab's session just became connected, advancing the
 * staleness baseline so a wipe from *before* this connection can never
 * disconnect it. The sentinel itself is deliberately left in place (see
 * the module header): other, older tabs may still need to read it.
 */
export function markCrossTabSessionConnected(at: number = Date.now()): void {
  sessionConnectedAt = at;
}

/** True when `at` is newer than this tab's own connection — i.e. not a stale sentinel. */
export function crossTabWipeIsNewerThanSession(at: number): boolean {
  return at > sessionConnectedAt;
}

/**
 * Marks a wipe handled; returns true only the first time for a given (or a
 * newer) timestamp, so the broadcast + sentinel + sweep re-check of one wipe
 * act once.
 */
export function markCrossTabWipeHandled(at: number): boolean {
  if (at <= lastHandledWipeAt) return false;
  lastHandledWipeAt = at;
  return true;
}

/**
 * Listens for other tabs' wipes over `BroadcastChannel` and the `storage`
 * sentinel event. Returns an unsubscribe. No-ops off web.
 *
 * The callback receives the event's `CrossTabWipeKind`: the broadcast
 * channel carries the publisher's kind, while the timestamp-only sentinel
 * (which cannot encode one) reports `'disconnect'` — see `CrossTabWipeKind`
 * for why that default is the safe reading.
 */
export function subscribeCrossTabWipe(
  onWipe: (at: number, kind: CrossTabWipeKind) => void
): () => void {
  if (!isWeb()) return () => undefined;

  const onBroadcast = (event: { data: unknown }) => {
    const message = parseWipeMessage(event.data);
    if (message !== null) onWipe(message.at, message.kind);
  };
  const onStorage = (event: unknown) => {
    if (typeof event !== 'object' || event === null) return;
    const record = event as { key?: unknown; newValue?: unknown };
    if (record.key !== CROSS_TAB_WIPE_STORAGE_KEY) return;
    const at = parseTimestamp(typeof record.newValue === 'string' ? record.newValue : null);
    if (at !== null) onWipe(at, 'disconnect');
  };

  let channel: BroadcastChannelLike | null = null;
  const Ctor = broadcastChannelConstructor();
  if (Ctor !== null) {
    try {
      channel = new Ctor(CROSS_TAB_WIPE_CHANNEL);
      if (typeof channel.addEventListener === 'function') {
        channel.addEventListener('message', onBroadcast);
      } else {
        channel.onmessage = onBroadcast;
      }
    } catch {
      channel = null;
    }
  }

  const win = windowLike();
  try {
    win?.addEventListener?.('storage', onStorage);
  } catch {
    // The broadcast channel alone still covers live tabs.
  }

  return () => {
    try {
      channel?.removeEventListener?.('message', onBroadcast);
    } catch {
      // Closing below is the teardown that matters.
    }
    try {
      channel?.close();
    } catch {
      // Already closed.
    }
    try {
      win?.removeEventListener?.('storage', onStorage);
    } catch {
      // The listener dies with the tab.
    }
  };
}

/** Test seam: resets the per-tab baselines so suites cannot leak into each other. */
export function resetCrossTabWipeForTests(): void {
  sessionConnectedAt = 0;
  lastHandledWipeAt = 0;
  ownSourceId = null;
}
