import type { Sockets2D } from "./attachments";
import { stringifyCanonical, type JsonObject } from "@takten/scene";

import { parseJson } from "./clipDoc";
import { DocReader } from "./reader";

/** What a part looks like. Everything it can name belongs together, so nothing is left of the set before. */
export interface SkinSetPartDoc {
  readonly sockets?: Sockets2D;
  /** null shows nothing. */
  readonly texture?: string | null;
  /** The point of the texture that sits on the part, as in `Sprite`. Default: 0.5. */
  readonly anchorX?: number;
  readonly anchorY?: number;
  /** For a part with a `SkinnedMesh2D`. */
  readonly skin?: string;
}

/** One look of a character: by the name of the part, "" for the entity that has the `SkinSet`. */
export interface SkinSetDoc {
  readonly parts: { readonly [part: string]: SkinSetPartDoc };
}

/** Checks a skin set and brings it into canonical form. Throws `DocumentError`. */
export function normalizeSkinSet(raw: unknown, file: string): SkinSetDoc {
  const reader = new DocReader(file);
  const doc = reader.section([], raw, ["parts"]);
  doc.map("parts", (path, _part, value) => {
    const look = reader.section(path, value, ["texture", "anchorX", "anchorY", "skin", "sockets"]);
    look.map("sockets", (at, id, raw) => {
      if (!id || id === "__proto__") reader.fail(at, "expected a socket name");
      const socket = reader.section(at, raw, ["x", "y", "rotation"]);
      socket.number("x");
      socket.number("y");
      socket.number("rotation", 0);
      return socket.out;
    });
    if (look.source["texture"] === null) look.out["texture"] = null;
    else if (look.has("texture")) look.text("texture");
    if (look.has("skin")) look.text("skin");
    for (const key of ["anchorX", "anchorY"]) {
      look.number(key, 0.5);
      if (look.has(key) && (look.has("skin") || !look.has("texture"))) {
        look.fail(key, "belongs to the texture of a sprite");
      }
    }
    if (!look.has("texture") && !look.has("skin") && !look.out["sockets"])
      look.fail("texture", "expected a texture, skin or sockets");
    return look.out;
  });
  if (!doc.out["parts"]) doc.fail("parts", "must not be empty");
  reader.finish();
  return doc.out as unknown as SkinSetDoc;
}

export const parseSkinSet = (text: string, file: string): SkinSetDoc =>
  normalizeSkinSet(parseJson(text, file), file);

export const serializeSkinSet = (doc: SkinSetDoc, file: string): string =>
  stringifyCanonical(normalizeSkinSet(doc, file) as unknown as JsonObject);
