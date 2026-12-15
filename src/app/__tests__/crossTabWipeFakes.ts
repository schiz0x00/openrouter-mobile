/**
 * Minimal `BroadcastChannel` fake shared by the cross-tab wipe suites.
 * Delivery reaches every other live instance on the same channel name.
 */

export type FakeBroadcastListener = (event: { data: unknown }) => void;

export class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];

  readonly name: string;
  listeners = new Set<FakeBroadcastListener>();
  onmessage: FakeBroadcastListener | null = null;
  closed = false;
  posted: unknown[] = [];

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.push(this);
  }

  addEventListener(type: string, callback: FakeBroadcastListener): void {
    if (type === 'message') this.listeners.add(callback);
  }

  removeEventListener(type: string, callback: FakeBroadcastListener): void {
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
