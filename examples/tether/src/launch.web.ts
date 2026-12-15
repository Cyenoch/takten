import type { Launch } from "./launch";

/** `?delay=60&jitter=20&loss=0.03` simulates a bad connection, `?relay=ws://...` uses another relay. */
export function readLaunch(): Launch {
  const params = new URLSearchParams(location.search);
  const number = (name: string) => Number(params.get(name) ?? 0);
  const [latency, jitter, loss] = [number("delay"), number("jitter"), number("loss")];
  return {
    relayUrl: params.get("relay") ?? `ws://${location.hostname}:4710`,
    network: latency + jitter + loss > 0 ? { latency, jitter, loss, lossy: true } : undefined,
  };
}
