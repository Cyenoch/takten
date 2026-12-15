import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";

export class StaticRootInvalidError extends Schema.TaggedError<StaticRootInvalidError>()(
  "StaticRootInvalidError",
  {
    rootPath: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/static] invalid staticDir "${this.rootPath}": ${this.detail}`;
  }
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".ktx2": "image/ktx2",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".bin": "application/octet-stream",
};

const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

function isInsideRoot(realRoot: string, candidateRealPath: string): boolean {
  return candidateRealPath === realRoot || candidateRealPath.startsWith(`${realRoot}${path.sep}`);
}

export interface StaticAssetHandler {
  readonly rootRealPath: string;
  readonly handle: (request: Request, pathname: string) => Promise<Response>;
}

export interface StaticAssetHandlerOptions {
  readonly staticDir: string | URL;
}

function notFoundResponse(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...STATIC_SECURITY_HEADERS,
    },
  });
}

function methodNotAllowedResponse(): Response {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      Allow: "GET, HEAD",
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...STATIC_SECURITY_HEADERS,
    },
  });
}

/**
 * Builds a hardened static file + SPA fallback handler for `createBundledServer`:
 * - Validates `staticDir` and `index.html` at startup;
 * - Blocks percent-encoding attacks, null bytes, backslashes, `..` traversal, and symlink escapes (`404`);
 * - Enforces `GET`/`HEAD` (`405` on other methods);
 * - Serves `If-Modified-Since -> 304 Not Modified` with `Cache-Control: no-cache`, `Last-Modified`, and security headers;
 * - Falls back to `index.html` only for extensionless SPA navigation routes (`404` for missing `.ext` assets).
 */
export function createStaticAssetHandler(options: StaticAssetHandlerOptions): StaticAssetHandler {
  const rawRoot =
    options.staticDir instanceof URL ? fileURLToPath(options.staticDir) : options.staticDir;
  const resolvedRoot = path.resolve(rawRoot);

  let rootRealPath: string;
  try {
    const rootStat = statSync(resolvedRoot);
    if (!rootStat.isDirectory()) {
      throw new StaticRootInvalidError({
        rootPath: resolvedRoot,
        detail: "staticDir is not a directory",
      });
    }
    rootRealPath = realpathSync(resolvedRoot);
    const indexCandidate = path.join(rootRealPath, "index.html");
    const indexReal = realpathSync(indexCandidate);
    if (!isInsideRoot(rootRealPath, indexReal) || !statSync(indexReal).isFile()) {
      throw new StaticRootInvalidError({
        rootPath: resolvedRoot,
        detail: "index.html must be a regular file inside staticDir",
      });
    }
  } catch (err) {
    if (err instanceof StaticRootInvalidError) {
      throw err;
    }
    throw new StaticRootInvalidError({
      rootPath: resolvedRoot,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const indexRealPath = realpathSync(path.join(rootRealPath, "index.html"));

  const serveResolvedFile = async (
    request: Request,
    fileRealPath: string,
    fileStat: { readonly size: number; readonly mtimeMs: number },
  ): Promise<Response> => {
    const ext = path.extname(fileRealPath).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
    const mtimeSecondsMs = Math.floor(fileStat.mtimeMs / 1_000) * 1_000;
    const lastModified = new Date(mtimeSecondsMs).toUTCString();

    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      "Last-Modified": lastModified,
      ...STATIC_SECURITY_HEADERS,
    };

    const ifModifiedSince = request.headers.get("if-modified-since");
    if (ifModifiedSince !== null) {
      const parsedIms = Date.parse(ifModifiedSince);
      if (Number.isFinite(parsedIms) && mtimeSecondsMs <= parsedIms) {
        return new Response(null, {
          status: 304,
          headers,
        });
      }
    }

    headers["Content-Length"] = String(fileStat.size);
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers,
      });
    }

    return new Response(Bun.file(fileRealPath), {
      status: 200,
      headers,
    });
  };

  return {
    rootRealPath,

    async handle(request, rawPathname) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return methodNotAllowedResponse();
      }

      if (rawPathname.includes("\0") || rawPathname.includes("\\")) {
        return notFoundResponse();
      }

      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(rawPathname);
      } catch {
        return notFoundResponse();
      }

      if (decodedPathname.includes("\0") || decodedPathname.includes("\\")) {
        return notFoundResponse();
      }

      // Reject traversal (`..`, `.`) and hidden/dotfile segments (`.env`, `.git`, `.well-known`) before disk or SPA fallback
      const segments = decodedPathname.split("/").filter((s) => s.length > 0);
      for (const seg of segments) {
        if (seg.startsWith(".")) {
          return notFoundResponse();
        }
      }

      const relativeSubpath = segments.length === 0 ? "index.html" : segments.join(path.sep);
      const candidatePath = path.resolve(rootRealPath, relativeSubpath);
      if (!isInsideRoot(rootRealPath, candidatePath)) {
        return notFoundResponse();
      }

      try {
        const candidateReal = await realpath(candidatePath);
        if (!isInsideRoot(rootRealPath, candidateReal)) {
          return notFoundResponse();
        }
        const st = await stat(candidateReal);
        if (st.isFile()) {
          return await serveResolvedFile(request, candidateReal, st);
        }
      } catch {
        // File does not exist: check SPA fallback eligibility below
      }

      const lastSegment = segments.at(-1) ?? "";
      const hasExtension = lastSegment.includes(".");
      if (hasExtension) {
        return notFoundResponse();
      }

      try {
        const indexStat = await stat(indexRealPath);
        if (!indexStat.isFile()) {
          return notFoundResponse();
        }
        return await serveResolvedFile(request, indexRealPath, indexStat);
      } catch {
        return notFoundResponse();
      }
    },
  };
}
