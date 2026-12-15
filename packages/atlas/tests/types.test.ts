import { describe, expect, test } from "bun:test";

import { createPixiAtlas } from "../pixi/index";
import {
  type AtlasFrameId,
  type AtlasMember,
  type AtlasNamedKey,
  type AtlasSchema,
  type AtlasSequenceKey,
  atlasFolder,
  createAtlasClient,
  defineAtlasConfig,
  EMPTY_ATLAS_MANIFEST,
  type InferAtlasSchema,
} from "../src/index";

const dynamicMode = "named" as "named" | "sequence";

const staticConfig = defineAtlasConfig({
  seq: ["a.webp", "b.webp", "c.webp"],
  hud: {
    images: {
      base: "ui/base.webp",
      knob: "ui/knob.webp",
    },
  },
  folderSeq: atlasFolder("fx/anim", { mode: "sequence" }),
  folderUnion: atlasFolder("fx/mixed", { mode: dynamicMode }),
});

type StaticSchema = InferAtlasSchema<typeof staticConfig>;

interface GeneratedSchema {
  readonly weapons: { readonly kind: "named"; readonly keys: "cleaver" | "fork" | "sub/blade" };
  readonly explosion: {
    readonly kind: "sequence";
    readonly indices: 0 | 1 | 2;
    readonly length: 3;
  };
}

function _typeChecks() {
  const staticClient = createAtlasClient<StaticSchema>(EMPTY_ATLAS_MANIFEST);
  const _okSeq0 = () => staticClient.frame("seq#0");
  const _okSeq2 = () => staticClient.frame("seq#2");
  const _okHud = () => staticClient.frame("hud/base");
  const _okTwoArgSeq = () => staticClient.get("seq", 1);
  const _okTwoArgHud = () => staticClient.get("hud", "knob");
  const _okFolderSeq = () => staticClient.frame("folderSeq#0");
  // Union mode folder allows both named & sequence forms rather than wrongly locking to "named"
  const _okFolderUnionNamed = () => staticClient.frame("folderUnion/item");
  const _okFolderUnionSeq = () => staticClient.frame("folderUnion#0");

  // @ts-expect-error sequence index 3 is out of bounds for 3-tuple
  const _badSeqIndex = () => staticClient.frame("seq#3");
  // @ts-expect-error wrong separator "/" for sequence entry
  const _badSeqSep = () => staticClient.frame("seq/0");
  // @ts-expect-error wrong separator "#" for named entry
  const _badHudSep = () => staticClient.frame("hud#base");
  // @ts-expect-error unknown member name in named entry
  const _badHudMember = () => staticClient.frame("hud/missing");
  // @ts-expect-error out-of-bounds two-arg sequence index
  const _badTwoArgSeq = () => staticClient.get("seq", 5);
  // @ts-expect-error unknown two-arg member
  const _badTwoArgHud = () => staticClient.get("hud", "unknown");

  // Default generic client without <S> must not collapse to never
  const genericClient = createAtlasClient(EMPTY_ATLAS_MANIFEST);
  const _okGenericNamed = () => genericClient.frame("any/name");
  const _okGenericSeq = () => genericClient.frame("any#0");

  // Distributive helper types over AtlasSchema and union keys must not collapse to never
  const _distSchemaFrameA: AtlasFrameId<AtlasSchema> = "any/name";
  const _distSchemaFrameB: AtlasFrameId<AtlasSchema> = "any#0";
  const _distUnionMemberA: AtlasMember<GeneratedSchema, "weapons" | "explosion"> = "cleaver";
  const _distUnionMemberB: AtlasMember<GeneratedSchema, "weapons" | "explosion"> = 2;
  const _seqKeyCheck: AtlasSequenceKey<GeneratedSchema> = "explosion";
  const _namedKeyCheck: AtlasNamedKey<GeneratedSchema> = "weapons";

  // Type guards narrow raw string into AtlasFrameId / AtlasKey
  const dynamicId = "weapons/cleaver" as string;
  const genClient = createAtlasClient<GeneratedSchema>(EMPTY_ATLAS_MANIFEST);
  const _guardedFrame = () => (genClient.has(dynamicId) ? genClient.frame(dynamicId) : undefined);
  const dynamicKey = "weapons" as string;
  const _guardedKey = () =>
    genClient.hasKey(dynamicKey) ? genClient.frames(dynamicKey) : undefined;

  const pixi = createPixiAtlas<GeneratedSchema>(EMPTY_ATLAS_MANIFEST);
  const _okNested = () => pixi.texture("weapons/sub/blade");
  const _okGenSeq = () => pixi.texture("explosion#2");
  const _okGenGet = () => pixi.get("weapons", "cleaver");
  const _okGenFrames = () => pixi.frames("explosion");

  // @ts-expect-error unknown weapon name
  const _badWeapon = () => pixi.texture("weapons/spoon");
  // @ts-expect-error out-of-bounds generated sequence index
  const _badGenIndex = () => pixi.texture("explosion#3");
  // @ts-expect-error unknown atlas key in load
  const _badLoadKey = () => pixi.load("nonexistent");

  return [
    _okSeq0,
    _okSeq2,
    _okHud,
    _okTwoArgSeq,
    _okTwoArgHud,
    _okFolderSeq,
    _okFolderUnionNamed,
    _okFolderUnionSeq,
    _badSeqIndex,
    _badSeqSep,
    _badHudSep,
    _badHudMember,
    _badTwoArgSeq,
    _badTwoArgHud,
    _okGenericNamed,
    _okGenericSeq,
    _distSchemaFrameA,
    _distSchemaFrameB,
    _distUnionMemberA,
    _distUnionMemberB,
    _seqKeyCheck,
    _namedKeyCheck,
    _guardedFrame,
    _guardedKey,
    _okNested,
    _okGenSeq,
    _okGenGet,
    _okGenFrames,
    _badWeapon,
    _badGenIndex,
    _badLoadKey,
  ];
}

describe("atlas compile-time type safety", () => {
  test("type check fixture compiles cleanly with strict @ts-expect-error guards", () => {
    expect(typeof _typeChecks).toBe("function");
  });
});
