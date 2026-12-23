import type { Request, Response } from "./work";

/** One cancellable generation. Late module loads and messages cannot update a closed view. */
export function runJob(request: Request, receive: (answer: Response) => void) {
  let active = true;
  let worker: Worker | undefined;
  const finish = (answer: Response) => {
    if (!active) return;
    active = false;
    worker?.terminate();
    receive(answer);
  };
  void import("./work")
    .then(({ workerUrl }) => {
      if (!active) return;
      worker = new Worker(workerUrl, { type: "module", name: "voxel-" + request.kind });
      worker.onmessage = ({ data }: MessageEvent<Response>) => finish(data);
      worker.onerror = (event) => finish({ error: event.message || "Voxel worker failed" });
      worker.postMessage(request);
    })
    .catch((error) => finish({ error: String(error) }));
  return () => {
    active = false;
    worker?.terminate();
  };
}
