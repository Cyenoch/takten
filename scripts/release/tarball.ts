export async function listTarballEntries(
  bytes: Uint8Array,
  tarball: string,
): Promise<readonly string[]> {
  try {
    const entries = await new Bun.Archive(bytes).files();
    return Array.from(entries, ([path]) => path.replace(/^\.\//, ""));
  } catch (cause) {
    throw new Error(
      `cannot read tarball ${tarball}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export async function extractTarball(
  bytes: Uint8Array,
  tarball: string,
  destination: string,
): Promise<void> {
  try {
    await new Bun.Archive(bytes).extract(destination);
  } catch (cause) {
    throw new Error(
      `cannot extract tarball ${tarball} to ${destination}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}
