/** Pixi modules that build functions from strings, and what they export. */
const GENERATORS: Readonly<Record<string, string>> = {
  compileBufferSync: "compileBufferSync",
  GenerateShaderSyncCode: "generateShaderSyncCode",
  generateUniformsSync: "generateUniformsSync",
  generateParticleUpdateFunction: "generateParticleUpdateFunction",
};

/**
 * Mini games and strict-CSP WebViews forbid `eval` and `new Function`. Pixi ships static replacements in `pixi.js/unsafe-eval`;
 * this installs them wherever Pixi is bundled and drops the generators they replace.
 */
export function pixiStaticCode(): Bun.BunPlugin {
  return {
    name: "pixi-static-code",
    setup(build) {
      build.onLoad({ filter: /[/\\]pixi\.js[/\\]lib[/\\]index\.mjs$/ }, async ({ path }) => ({
        contents: `${await Bun.file(path).text()}\nimport "./unsafe-eval/init.mjs";\n`,
        loader: "js",
      }));
      build.onLoad(
        { filter: /[/\\]pixi\.js[/\\]lib[/\\].*[/\\]unsafeEvalSupported\.mjs$/ },
        () => ({ contents: "export const unsafeEvalSupported = () => false;", loader: "js" }),
      );
      build.onLoad(
        {
          filter: new RegExp(
            `[/\\\\]pixi\\.js[/\\\\]lib[/\\\\].*[/\\\\](?:${Object.keys(GENERATORS).join("|")})\\.mjs$`,
          ),
        },
        ({ path }) => {
          const name = GENERATORS[/([^/\\]+)\.mjs$/.exec(path)?.[1] ?? ""];
          if (!name) throw new Error(`[build] unexpected Pixi module ${path}`);
          return {
            contents: `export function ${name}() { throw new Error("[pixi] ${name} needs dynamic code; pixi.js/unsafe-eval was not installed"); }`,
            loader: "js",
          };
        },
      );
    },
  };
}
