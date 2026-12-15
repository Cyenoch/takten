import type { BunPlugin } from "bun";

const PACKAGES =
  /[\\/]node_modules[\\/](react|react-dom|scheduler|use-sync-external-store|@base-ui[\\/]\w+|@tanstack[\\/][\w-]+)[\\/].*\.m?js$/;

/** The bundle calls `jsxDEV`, which React only has in its development build. */
const JSX = `
const runtime = require("./jsx-runtime.js");
exports.Fragment = runtime.Fragment;
exports.jsxDEV = runtime.jsx;
`;

/**
 * React without its checks for development, which take as long as the rest of a frame while something is
 * dragged. The bundle as a whole is one for development, because the game in it is.
 */
export const productionReact: BunPlugin = {
  name: "production-react",
  setup(build) {
    build.onLoad({ filter: PACKAGES }, async ({ path }) => ({
      contents: path.endsWith("jsx-dev-runtime.js")
        ? JSX
        : (await Bun.file(path).text()).replaceAll("process.env.NODE_ENV", '"production"'),
      loader: "js",
    }));
  },
};
