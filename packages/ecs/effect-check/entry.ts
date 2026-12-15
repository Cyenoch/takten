// What a consumer imports: the core entry plus the Effect adapter, bundled together by the test so
// both share one copy of the core while `effect` resolves from this folder's node_modules.
export * from "../src/index";
export * from "../effect/index";
