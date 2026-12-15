import type { Problem } from "@takten/tools-host";

import { Store } from "./store";

/** What refused imports say. The service sends it, and they run again after every save until nothing is refused. */
export const imports = new Store<{ readonly refused: readonly Problem[] }>({ refused: [] });
