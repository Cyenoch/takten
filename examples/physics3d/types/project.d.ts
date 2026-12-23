/** The project typecheck has the exact generated module. */
declare module "@project/collision" {
  export const baked: readonly import("@takten/physics3d").GeometryInput3D[];
}

declare module "@project/documents" {
  export const navigation3D: Readonly<
    Record<string, import("@takten/navigation/spatial").NavigationAsset3D>
  >;
}
