import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const folded = (name: string) => name.normalize("NFC").toLowerCase();

/**
 * The path as the disk writes it, or undefined if there is nothing. Where upper and lower case are the same, `rock.png`
 * finds `Rock.png`, which a phone or a server does not.
 */
export function spellingOnDisk(dir: string, path: string): string | undefined {
  const found: string[] = [];
  for (const name of path.split("/")) {
    const folder = join(dir, ...found);
    if (!existsSync(join(folder, name))) return undefined;
    const names = readdirSync(folder);
    const same = names.includes(name) ? name : names.find((n) => folded(n) === folded(name));
    found.push(same ?? name);
  }
  return found.join("/");
}
