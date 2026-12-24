declare module "@project/documents" {
  export const collisionInputs: Readonly<Record<string, string>>;
}
/** Workspace declaration. Takten generates the project module from the shader. */
declare module "@project/shaders.gen" {
  export const RING_SHADER: import("@takten/render").SurfaceProgram<{
    readonly closing: "float";
    readonly danger: "float";
    readonly circumference: "float";
  }>;
  export const CRUST_SHADER: import("@takten/render").SurfaceProgram<{ readonly span: "float" }>;
}

declare module "@project/documents" {
  export const documents: Readonly<Record<string, import("@takten/scene/runtime").SceneData>>;
  export const names: Readonly<Record<string, import("@takten/scene/runtime").NameList>>;
  export const navigation3D: Readonly<
    Record<string, import("@takten/navigation/spatial").NavigationAsset3D>
  >;
}

// Workspace checks can run before the project bindings have been generated.
declare module "@project/subpackages" {
  export const subpackages: {
    readonly models: typeof import("../src/stage");
    readonly multiplayer: typeof import("../src/multiplayer");
  };
}

declare module "@project/sounds" {
  export const sounds: import("@takten/audio").SoundLevels;
}

declare module "@project/tables" {
  type Definitions = typeof import("../src/tables").default.tables;
  type Row<K extends keyof Definitions> = import("@takten/tables/schema").DecodedTableRow<
    Definitions[K]["columns"]
  >;
  type Ref<K extends keyof Definitions> = import("@takten/tables").MainTableRef<
    Row<K>["id"],
    Row<K>
  >;
  export type LootRow = Row<"loot">;
  export type AttachmentsRow = Row<"attachments">;
  export type SurfacesRow = Omit<Row<"surfaces">, "id"> & {
    readonly id: (typeof import("../src/royale/control").surfaceIds)[number];
  };
  export type WeaponsRow = Row<"weapons">;
  export const ammo: Ref<"ammo">;
  export const attachments: Ref<"attachments">;
  export const backpacks: Ref<"backpacks">;
  export const carrier: Ref<"carrier">;
  export const evo: Ref<"evo">;
  export const healing: Ref<"healing">;
  export const helmets: Ref<"helmets">;
  export const knockdown: Ref<"knockdown">;
  export const ordnance: Ref<"ordnance">;
  export const sites: Ref<"sites">;
  export const weapons: Ref<"weapons">;
  export const motion: Ref<"motion">;
  export const flight: Ref<"flight">;
  export const rings: Ref<"rings">;
  export const audio: Ref<"audio">;
  export const loot: Ref<"loot">;
  export const pool: Ref<"pool">;
  export const surfaces: import("@takten/tables").MainTableRef<SurfacesRow["id"], SurfacesRow>;
  export const effects: Ref<"effects">;
  export const routes: Ref<"routes">;
  export const props: Ref<"props">;
  export const sights: Ref<"sights">;
}

declare module "@project/rooms" {
  export const roomManifest: import("@takten/api-client/rooms").RoomManifest;
}

declare module "@project/migrations.gen" {
  export const migrations: readonly import("@takten/server/db").MigrationDefinition[];
}
