import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const lamps = defineTable("lamps", {
  columns: {
    id: col.id(),
    nameKey: col.message(),
    lightRadius: col.num({ min: 1 }),
    energy: col.num({ min: 0 }),
    note: col.devNote(),
  },
});

export default defineDatabase({ tables: { lamps } });
