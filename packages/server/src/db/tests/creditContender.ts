import { Effect } from "effect";

import { getAdminCredit, type IssueAdminCreditInput, issueAdminCredit } from "../adminCredit";
import { bunSqlClientLayer } from "../bun";

// SQLite's lock wait can block the JS thread. Keep the competing connection in its own process.
interface Request {
  readonly url: string;
  readonly input: IssueAdminCreditInput;
  readonly operation: "issue" | "recover";
}

process.once("message", async ({ url, input, operation }: Request) => {
  const receipt = await Effect.runPromise(
    Effect.gen(function* () {
      const existing = yield* getAdminCredit(input);
      if (operation === "recover") return existing;
      process.send?.({ found: existing !== undefined });
      return yield* issueAdminCredit(input);
    }).pipe(Effect.provide(bunSqlClientLayer({ url }))),
  );
  process.stdout.write(JSON.stringify(receipt ?? null));
  process.disconnect?.();
});
