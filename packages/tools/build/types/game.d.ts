/** What every game finds besides the browser's own names. Copied into its folder `.takten`. */
interface ImportMeta {
  readonly env: {
    /** Replaced by a literal in every build, so branches for other platforms are dropped. */
    readonly PLATFORM: "web" | "native" | "wechat" | "douyin" | "headless";
    /** Different for every release with other code or content; "dev" if this is not a release. */
    readonly BUILD_ID: string;
  };
}

/** Builds replace `process.env.NODE_ENV`; there is no other `process` in a game. */
declare var process: { readonly env: { readonly NODE_ENV: string } };

/** The path for `platform.loadWasm`. */
declare module "*.wasm" {
  const path: string;
  export default path;
}
