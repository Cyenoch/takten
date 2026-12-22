import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function withAdminTestDatabase(
  pg: string | undefined,
  prefix: string,
  run: (url: string) => Promise<void>,
) {
  if (pg === undefined) {
    const dir = await mkdtemp(join(tmpdir(), `takten-${prefix}-`));
    try {
      await run(join(dir, `${prefix}.sqlite`));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return;
  }

  const admin = new SQL(pg);
  const db = `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
  try {
    await admin.unsafe(`CREATE DATABASE ${db}`);
    try {
      await run(new URL("/" + db, pg).href);
    } finally {
      await admin.unsafe(`DROP DATABASE ${db}`);
    }
  } finally {
    await admin.close();
  }
}
