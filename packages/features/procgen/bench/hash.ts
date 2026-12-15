/** Prints a hash per generator. They must be the same under Bun and Node (bundle it with `bun build --target=node`). */
import { outputHashes } from "./outputs";

for (const seed of [1, 12345]) console.log(JSON.stringify(outputHashes(seed)));
