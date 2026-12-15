/**
 * Cross-tab wipe propagation (web only). On web the key lives only in this
 * tab's memory, so a wipe in one tab is invisible to a second live tab —
 * which would keep authenticating with the deleted key. Two channels carry
 * only a timestamp (never a secret): the `BroadcastChannel` for live tabs,
 * and a `localStorage` sentinel read by the foreground sweep of a tab that
 * was frozen when the broadcast posted. The sentinel is deliberately not
 * deleted on reconnect (a frozen sibling may still need it); staleness is
 * handled by each tab's own connected-at baseline. Off web everything no-ops.
 */

import { Platform } from 'react-native';

export const CROSS_TAB_WIPE_CHANNEL = 'or.credential.wipe.v1';

/** The `localStorage` sentinel key. Its value is an epoch-ms timestamp, nothing else. */
export const CROSS_TAB_WIPE_STORAGE_KEY = 'or.credentialWipe.v1';

const MESSAGE_TYPE = 'or.credential-wiped';

/**
 * `'wipe'` (Delete-all) also clears the receiving tab's public cache, which
 * the publishing tab deleted; `'disconnect'` leaves it intact. The kind rides
 * only on the broadcast message, so a sentinel-only receipt reads as
 * `'disconnect'` — never clear a catalog on an ambiguous signal.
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
 * Future-skew bound for wipe timestamps. Without it, a far-future stamp
 * (a corrected clock excursion) would poison `lastHandledWipeAt` and mute
 * every later genuine wipe. Future-side only: old sentinels stay valid,
 * since staleness is the session baseline's job.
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
 * Broadcasts a wipe/disconnect and writes the sentinel. Best-effort: a tab
 * with neither channel keeps its process-local behaviour. Returns `at`.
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
 * Records this session's connected-at baseline. The sentinel is left in
 * place (see the module header): older tabs may still need it.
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
 * event. Returns an unsubscribe. No-ops off web.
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
