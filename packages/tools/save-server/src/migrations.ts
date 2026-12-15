import type { MigrationDefinition } from "@takten/server/db";

export const saveServerMigrations: ReadonlyArray<MigrationDefinition> = [
  {
    version: 1,
    name: "save_server_init",
    dialect: "portable",
    sql: `
      CREATE TABLE save_sessions (
        token_hash TEXT PRIMARY KEY,
        player TEXT NOT NULL,
        expires BIGINT NOT NULL
      );

      CREATE TABLE saves (
        id TEXT PRIMARY KEY,
        player TEXT NOT NULL,
        kind TEXT NOT NULL,
        slot TEXT NOT NULL,
        text TEXT NOT NULL,
        bytes BIGINT NOT NULL CHECK (bytes >= 0),
        revision TEXT NOT NULL,
        UNIQUE (player, kind, slot)
      );

      CREATE INDEX idx_saves_player_kind
        ON saves (player, kind, slot);
    `,
  },
];
