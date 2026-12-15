import { workerCode } from "./bundle" with { type: "macro" };
import type { Answer, Job, Question } from "./job";

let address: string | undefined;

/** Asks a worker of its own. The function it returns ends it, whatever it is doing. */
export function ask(job: Job, question: Question, answered: (answer: Answer) => void): () => void {
  address ??= URL.createObjectURL(new Blob([workerCode()], { type: "text/javascript" }));
  const worker = new Worker(address, { type: "module" });
  const last = (answer: Answer) => {
    worker.terminate();
    answered(answer);
  };
  worker.onmessage = ({ data }: MessageEvent<Answer>) => last(data);
  worker.onerror = ({ message }) => last({ kind: "error", message });
  worker.postMessage({ job, question });
  return () => worker.terminate();
}
