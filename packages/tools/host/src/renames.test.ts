import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

import { classifyRenameErrno, renameAtomic } from "./index";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-renames-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

test("classifyRenameErrno maps 0 to done, EEXIST to exists, ENOTSUP/EOPNOTSUPP/ENOSYS to unsupported, and EINVAL to refused", () => {
  const { EEXIST, EINVAL, ENOENT, ENOTSUP, EOPNOTSUPP, ENOSYS } = constants.errno;
  expect(classifyRenameErrno(0, "/a")).toEqual({ status: "done" });
  expect(classifyRenameErrno(EEXIST, "/a")).toEqual({ status: "exists" });
  expect(classifyRenameErrno(EINVAL, "/a")).toEqual({
    status: "refused",
    errno: EINVAL,
    path: "/a",
  });
  expect(classifyRenameErrno(ENOENT, "/a")).toEqual({
    status: "refused",
    errno: ENOENT,
    path: "/a",
  });
  for (const code of [ENOTSUP, EOPNOTSUPP, ENOSYS]) {
    if (typeof code !== "number") continue;
    expect(classifyRenameErrno(code, "/a")).toMatchObject({ status: "unsupported" });
  }
});

test("renameAtomic reports done, exists, and refused with errno and path", () => {
  const a = join(temp, "a.txt");
  const b = join(temp, "b.txt");
  const existing = join(temp, "existing.txt");
  writeFileSync(a, "alpha");
  writeFileSync(existing, "beta");

  expect(renameAtomic(a, existing, "new")).toEqual({ status: "exists" });
  expect(readFileSync(existing, "utf8")).toBe("beta");

  expect(renameAtomic(a, b, "new")).toEqual({ status: "done" });
  expect(existsSync(a)).toBe(false);
  expect(readFileSync(b, "utf8")).toBe("alpha");

  const missing = join(temp, "missing.txt");
  const dest = join(temp, "dest.txt");
  expect(renameAtomic(missing, dest, "new")).toEqual({
    status: "refused",
    errno: constants.errno.ENOENT,
    path: dest,
  });
});

test("swap exchanges two existing entries atomically, and Windows says it cannot", () => {
  const a = join(temp, "swap-a.txt");
  const b = join(temp, "swap-b.txt");
  writeFileSync(a, "alpha");
  writeFileSync(b, "beta");
  if (process.platform === "win32") {
    expect(renameAtomic(a, b, "swap")).toMatchObject({ status: "unsupported" });
    return;
  }
  expect(renameAtomic(a, b, "swap")).toEqual({ status: "done" });
  expect(readFileSync(a, "utf8")).toBe("beta");
  expect(readFileSync(b, "utf8")).toBe("alpha");
});
