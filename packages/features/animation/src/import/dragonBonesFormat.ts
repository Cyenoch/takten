/** The parts of a DragonBones 5.5 `*_ske.json` that the import reads. Angles are degrees. */
export interface RawFile {
  readonly version?: string;
  readonly compatibleVersion?: string;
  readonly frameRate?: number;
  readonly armature?: readonly RawArmature[];
}

/** Some exports write flags as text. */
export type RawFlag = boolean | number | string;

const OFF: readonly unknown[] = [false, 0, "", "0", "false", "null", "undefined", "NaN"];

export const isOn = (flag: RawFlag | undefined, standard: boolean): boolean =>
  flag === undefined ? standard : !OFF.includes(flag);

export interface RawTransform {
  readonly rotate?: number;
  readonly skew?: number;
  readonly x?: number;
  readonly y?: number;
  readonly skX?: number;
  readonly skY?: number;
  readonly scX?: number;
  readonly scY?: number;
}

export interface RawArmature {
  readonly name: string;
  readonly frameRate?: number;
  readonly defaultActions?: RawActions;
  readonly bone?: readonly RawBone[];
  readonly slot?: readonly RawSlot[];
  readonly skin?: readonly RawSkin[];
  readonly ik?: readonly RawIk[];
  readonly animation?: readonly RawAnimation[];
}

export interface RawBone {
  readonly name: string;
  readonly parent?: string;
  readonly type?: string;
  readonly length?: number;
  readonly transform?: RawTransform;
  readonly inheritTranslation?: RawFlag;
  readonly inheritRotation?: RawFlag;
  readonly inheritScale?: RawFlag;
  readonly inheritReflection?: RawFlag;
}

/** Multipliers from 0 to 100, offsets from -255 to 255. */
export interface RawColor {
  readonly aM?: number;
  readonly rM?: number;
  readonly gM?: number;
  readonly bM?: number;
  readonly aO?: number;
  readonly rO?: number;
  readonly gO?: number;
  readonly bO?: number;
}

export interface RawSlot {
  readonly zIndex?: number;
  readonly actions?: RawActions;
  readonly name: string;
  readonly parent: string;
  readonly displayIndex?: number;
  readonly blendMode?: string | number;
  readonly color?: RawColor;
}

export interface RawSkin {
  readonly name?: string;
  readonly slot?: readonly {
    readonly name: string;
    readonly display?: readonly (RawDisplay | null)[];
  }[];
}

export interface RawDisplay {
  readonly inheritDeform?: RawFlag;
  readonly actions?: RawActions;
  readonly name: string;
  readonly path?: string;
  readonly type?: string | number;
  readonly transform?: RawTransform;
  readonly pivot?: { readonly x?: number; readonly y?: number };
  /** Name of the mesh whose geometry this one uses. */
  readonly share?: string;
  /** Source skin of a shared mesh. Empty and omitted both mean "default". */
  readonly skin?: string;
  readonly vertices?: readonly number[];
  readonly uvs?: readonly number[];
  readonly triangles?: readonly number[];
  /** For each vertex the number of bones, then index and weight of each. */
  readonly weights?: readonly number[];
  readonly slotPose?: readonly number[];
  /** Index and matrix of each bone. */
  readonly bonePose?: readonly number[];
}

export interface RawIk {
  readonly name: string;
  readonly bone: string;
  readonly target: string;
  readonly bendPositive?: RawFlag;
  readonly chain?: number;
  readonly weight?: number;
  readonly scale?: RawFlag;
}

export interface RawAction {
  readonly ints?: readonly number[];
  readonly floats?: readonly number[];
  readonly strings?: readonly string[];
  readonly gotoAndPlay?: string;
  readonly type?: number | string;
  readonly name?: string;
  readonly slot?: string;
  readonly bone?: string;
}

export type RawActions = string | readonly RawAction[];

export interface RawFrame {
  readonly transform?: RawTransform;
  readonly tweenRotate?: number;
  readonly duration?: number;
  /** Without one, and without a curve, the value stays until the next frame. */
  readonly tweenEasing?: number | null;
  readonly curve?: readonly number[];
  readonly x?: number;
  readonly y?: number;
  readonly rotate?: number;
  readonly skew?: number;
  readonly clockwise?: number;
  /** Which display a slot shows, -1 for none, or its colour. */
  readonly value?: number | RawColor;
  /** The colour in files of some versions. */
  readonly color?: RawColor;
  /** The display in files of some versions. */
  readonly displayIndex?: number;
  readonly zOrder?: readonly number[];
  readonly vertices?: readonly number[];
  readonly offset?: number;
  readonly weight?: number;
  readonly bendPositive?: RawFlag;
  readonly event?: RawActions;
  readonly sound?: RawActions;
  readonly action?: RawActions;
  readonly events?: RawActions;
  readonly actions?: RawActions;
}

export interface RawTimeline {
  readonly scale?: number;
  readonly offset?: number;
  readonly frame?: readonly RawFrame[];
}

export interface RawAnimation {
  readonly name: string;
  readonly scale?: number;
  readonly duration?: number;
  readonly playTimes?: number;
  readonly frame?: readonly RawFrame[];
  readonly zOrder?: RawTimeline;
  readonly bone?: readonly (RawTimeline & {
    readonly name: string;
    readonly translateFrame?: readonly RawFrame[];
    readonly rotateFrame?: readonly RawFrame[];
    readonly scaleFrame?: readonly RawFrame[];
  })[];
  readonly slot?: readonly (RawTimeline & {
    readonly name: string;
    readonly displayFrame?: readonly RawFrame[];
    readonly colorFrame?: readonly RawFrame[];
  })[];
  readonly ffd?: readonly (RawTimeline & {
    readonly name: string;
    readonly slot?: string;
    readonly skin?: string;
  })[];
  readonly ik?: readonly (RawTimeline & { readonly name: string })[];
  /** Timelines of DragonBones 5.6. */
  readonly timeline?: readonly { readonly name?: string; readonly type?: number }[];
}
