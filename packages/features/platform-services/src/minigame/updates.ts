import type { UpdatesApi } from "../contracts";

export interface HostUpdateManager {
  onUpdateReady(listener: () => void): void;
  applyUpdate(): void;
}

/** The host checks and downloads by itself. Its listeners cannot be removed. */
export function createUpdates(
  onDispose: (cleanup: () => void) => void,
  manager: HostUpdateManager,
  onStateHook?: (hook: { capture(): boolean; restore(nextReady: boolean): void }) => void,
): UpdatesApi {
  const listeners = new Set<() => void>();
  let ready = false;
  onDispose(() => listeners.clear());
  manager.onUpdateReady(() => {
    ready = true;
    for (const listener of listeners) listener();
  });
  onStateHook?.({
    capture: () => ready,
    restore(nextReady) {
      const becameReady = !ready && nextReady;
      ready = nextReady;
      if (becameReady) {
        for (const listener of Array.from(listeners)) listener();
      }
    },
  });
  return {
    get ready() {
      return ready;
    },
    onReady(listener) {
      const own = () => listener();
      listeners.add(own);
      return () => void listeners.delete(own);
    },
    restart() {
      if (!ready) throw new Error("[platform-services] no update is ready: check `ready` first");
      manager.applyUpdate();
    },
  };
}
