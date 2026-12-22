import type { SQL } from "bun";
import type { SqlClient } from "effect/sql";

// Transformed views share the same transaction service and physical driver.
type BunDriver =
  | { readonly dialect: "pg"; readonly pool: SQL }
  | { readonly dialect: "sqlite"; readonly safeIntegers: boolean };

export const bunDrivers = new WeakMap<SqlClient.SqlClient["transactionService"], BunDriver>();
