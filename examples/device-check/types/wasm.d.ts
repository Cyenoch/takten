/** Only for the typecheck of the whole repository, which does not see `.takten/`. */
declare module "*.wasm" {
  const path: string;
  export default path;
}
