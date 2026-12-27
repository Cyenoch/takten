/** Serializable projection of one delivered glTF. All node indices refer to the final glTF. */
export interface ModelAnimationData {
  readonly defaultScene: string;
  readonly scenes: readonly ModelSceneData[];
  readonly clips: readonly ModelTakeData[];
}

export interface ModelTransform {
  readonly translation: readonly number[];
  /** Unit quaternion, XYZW. */
  readonly rotation: readonly number[];
  readonly scale: readonly number[];
}

export interface ModelNodeData extends ModelTransform {
  readonly id: string;
  readonly index: number;
  /** glTF index, or -1 for a scene root. */
  readonly parent: number;
  readonly weights?: readonly number[];
}

export interface ModelSceneData {
  readonly name: string;
  /** Parent before child, including ordinary nodes. */
  readonly nodes: readonly ModelNodeData[];
  readonly sockets?: readonly (ModelTransform & { readonly id: string; readonly node: number })[];
}

export interface ModelTakeData {
  readonly id?: string;
  readonly name: string;
  readonly duration: number;
  readonly channels: readonly ModelChannelData[];
}

export interface ModelChannelData {
  readonly node: number;
  readonly path: "translation" | "rotation" | "scale" | "weights";
  readonly interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
  readonly times: readonly number[] | Readonly<Float32Array>;
  /** Flat glTF accessor order. Cubic values include both tangents per key. */
  readonly values: readonly number[] | Readonly<Float32Array>;
}

export interface ModelBindingDoc {
  readonly source: string;
  readonly scene?: string;
  readonly clip: string;
  readonly mask?: readonly string[];
  readonly includeDescendants?: boolean;
  readonly rootMotion?: {
    readonly node: string;
    readonly x?: boolean;
    readonly y?: boolean;
    readonly z?: boolean;
    readonly yaw?: boolean;
  };
}

export interface ModelBindingData {
  readonly source: string;
  readonly scene: ModelSceneData;
  readonly take: ModelTakeData;
  readonly mask?: readonly number[];
  readonly rootMotion?: ModelBindingDoc["rootMotion"];
  /** Cumulative unwrapped heading relative to the first sample, in radians. */
  readonly yaw?: ModelYawData;
}

export interface ModelYawData {
  readonly times: readonly number[];
  readonly turns: readonly number[];
}
