import type { EntryApi, EntryInfo } from "../contracts";
import type { HostEntry, HostServicesApi } from "./host";

const read = ({
  query = {},
  scene,
  shareTicket,
  launch_from,
  location,
}: HostEntry = {}): EntryInfo => {
  const ticket = typeof shareTicket === "string" ? shareTicket.trim() : "";
  return {
    query,
    ...(scene !== undefined && { scene: String(scene) }),
    ...(ticket && { shareTicket: ticket }),
    // Unverified: from Douyin's documentation, not seen on a client. WeChat sends neither field.
    from: launch_from === "homepage" && location === "sidebar_card" ? "sidebar" : "other",
  };
};

const isEmpty = (query: object): boolean => Object.keys(query).length === 0;

/**
 * The launch is reported twice, by `getLaunchOptionsSync` and by the first `onShow`, and clients differ in which of them
 * has everything. So an `onShow` that follows no `onHide` only adds to the launch.
 */
export function createEntry(
  onDispose: (cleanup: () => void) => void,
  api: HostServicesApi,
): EntryApi {
  const listeners = new Set<(entry: EntryInfo) => void>();
  let current = read(api.getLaunchOptionsSync?.());
  let left = false;
  const onHide = () => void (left = true);
  const onShow = (host: HostEntry | undefined) => {
    const before = current;
    const next = read(host);
    if (left) {
      current = next;
    } else {
      const shareTicket = next.shareTicket ?? before.shareTicket;
      current = {
        ...before,
        ...next,
        query: isEmpty(next.query) ? before.query : next.query,
        ...(shareTicket !== undefined && { shareTicket }),
        from: before.from === "other" ? next.from : before.from,
      };
      const same = JSON.stringify(before.query) === JSON.stringify(current.query);
      if (same && before.from === current.from && before.shareTicket === current.shareTicket) {
        return;
      }
    }
    left = false;
    for (const listener of Array.from(listeners)) listener(current);
  };
  api.onHide?.(onHide);
  api.onShow?.(onShow);
  onDispose(() => {
    api.offHide?.(onHide);
    api.offShow?.(onShow);
    listeners.clear();
  });
  return {
    get current() {
      return current;
    },
    onEnter(listener) {
      const own = (entry: EntryInfo) => listener(entry);
      listeners.add(own);
      listener(current);
      return () => void listeners.delete(own);
    },
  };
}
