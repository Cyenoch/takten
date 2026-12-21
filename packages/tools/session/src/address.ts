import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ensureSafeEngineDir } from "@takten/tools-host";
import { Schema } from "effect";

import { ProjectFiles } from "./files";
import { LoopbackUrl, loopbackOrigin } from "./loopback";

export const ALIVE_PATH = "/_session/alive";

const addressSchema = Schema.Struct({
  /** Of the server, e.g. `http://localhost:4310/`. Validated before any network probe. */
  url: LoopbackUrl,
  /** New for every run. Whoever has it may change the project. */
  token: Schema.String.check(Schema.isMinLength(1)),
  pid: Schema.Int,
});

/** Where the live session of a project can be reached. */
export type SessionAddress = (typeof addressSchema)["Type"];

const ANSWER_MS = 3000;

const RECORD = "session.json";

const recordOf = async (root: string) =>
  (await ProjectFiles.open(root)).locate(`.takten/${RECORD}`);

/** The path of a file in the folder that Git ignores, which is made if it is missing. */
export async function engineFile(root: string, name: string): Promise<string> {
  const file = (await ProjectFiles.open(root)).locate(`.takten/${name}`);
  const engineDir = await ensureSafeEngineDir(root);
  if (dirname(file) !== engineDir) {
    await mkdir(dirname(file), { recursive: true });
  }
  return file;
}

async function readRecord(root: string): Promise<SessionAddress | null> {
  let text: string;
  try {
    text = await readFile(await recordOf(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return Schema.decodeUnknownSync(addressSchema)(JSON.parse(text));
}

async function isAlive({ url, token, pid }: SessionAddress): Promise<boolean> {
  try {
    const response = await fetch(new URL(ALIVE_PATH, loopbackOrigin(url)), {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    // Something else may listen on that port by now; only the live session answers 204 without redirecting.
    if (response.status === 204) return true;
    await response.body?.cancel().catch(() => {});
    return false;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "TimeoutError")) return false;
    const message = `[session] process ${pid} has this project open but does not answer`;
    throw new Error(message, { cause: error });
  }
}

/** The live session of the project, or null. A record that a crash left behind is removed. */
export async function findSession(root: string): Promise<SessionAddress | null> {
  const address = await readRecord(root);
  if (!address) return null;
  if (await isAlive(address)) return address;
  await removeRecord(root, address);
  return null;
}

/** Makes `address` the live session of the project. Throws if there is one already. */
export async function publishSession(root: string, address: SessionAddress): Promise<void> {
  const record = await engineFile(root, RECORD);
  const temporary = `${record}-${crypto.randomUUID()}`;
  try {
    // Only this user may read it. `Bun.write` ignores the mode.
    await writeFile(temporary, `${JSON.stringify(address, null, 2)}\n`, { mode: 0o600 });
    // Unlike a rename, a link fails if another process was faster.
    await link(temporary, record);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error("[session] this project is already open in another session", { cause: error });
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Does nothing if the record is missing, corrupted, or belongs to another session by now. */
export async function removeRecord(root: string, { token }: SessionAddress): Promise<void> {
  let existing: SessionAddress | null;
  try {
    existing = await readRecord(root);
  } catch (error) {
    if (error instanceof SyntaxError || Schema.isSchemaError(error)) return;
    throw error;
  }
  if (existing?.token === token) await rm(await recordOf(root), { force: true });
}
