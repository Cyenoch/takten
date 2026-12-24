import { DataError, type DataReader } from "@takten/assets";
import type { BlendOptions, QualityTier } from "@takten/render";
import { readUse, type VfxUse } from "./library";
import type { VfxDoc, VfxLayer } from "./types";

export const VFX_TIERS = ["low", "medium", "high"] as const;

export interface VfxProgramOutput extends BlendOptions {
  readonly size: number;
  readonly color: number;
  readonly opacity?: number;
}

export interface VfxProgramSource {
  readonly program: VfxUse;
  readonly execution?: "cpu" | "compute";
  readonly computeTiers?: readonly QualityTier[];
  readonly fallback?: VfxUse;
  /** Recorded when a portable release removes the compute alternative. */
  readonly fallbackReason?: string;
  readonly output?: VfxProgramOutput;
}

export function readProgramSource(source: DataReader, parameters: VfxDoc["parameters"]) {
  const execution = source.optional("execution", (v) => v.oneOf(["cpu", "compute"]), "cpu");
  source.only(
    "program",
    "execution",
    "output",
    ...(execution === "compute" ? ["fallback", "computeTiers"] : ["fallbackReason"]),
  );
  if (source.has("fallbackReason")) source.at("fallbackReason").string();
  readUse(source.at("program"), parameters);
  if (source.has("output")) {
    const output = source.at("output").only("size", "color", "opacity", "blend", "sourceAlpha");
    output.optional(
      "blend",
      (v) => v.oneOf(["normal", "add", "multiply", "screen", "erase", "subtract"]),
      undefined,
    );
    output.optional("sourceAlpha", (v) => v.oneOf(["straight", "premultiplied"]), undefined);
    output.at("size").number(Number.MIN_VALUE);
    output.at("color").integer(0, 0xffffff);
    output.optional("opacity", (v) => v.number(0, 1), 1);
  }
  if (source.has("fallback")) readUse(source.at("fallback"), parameters);
  if (source.has("computeTiers")) {
    const tiers = source.at("computeTiers");
    const names = tiers.list().map((t) => t.oneOf(VFX_TIERS));
    if (!names.length || new Set(names).size !== names.length)
      tiers.fail("expected distinct quality tiers");
  }
}

export function portableFlipbook({ source }: VfxLayer) {
  return (
    "billboard" in source && typeof source.billboard === "object" && source.billboard.portableOnly
  );
}

/** Resolve one device and quality snapshot before requesting any dependencies. */
export function selectVfxProfile(
  doc: VfxDoc,
  file: string,
  quality: QualityTier,
  compute: boolean,
  reason?: string,
) {
  const fallbacks = new Map<string, string>();
  const layers = doc.layers.map((layer, index) => {
    const { source } = layer;
    if (!("program" in source) || source.execution !== "compute") return layer;
    const enabled = source.computeTiers?.includes(quality) ?? true;
    if (compute && enabled && doc.space === "spatial") {
      if (source.output?.blend === "multiply" || source.output?.blend === "subtract")
        throw new DataError(
          file,
          ["layers", index, "source", "output", "blend"],
          "resident particle profile requires CPU execution for destination reads",
        );
      if (layer.material)
        throw new DataError(
          file,
          ["layers", index, "material"],
          `layer "${layer.id}" material "${layer.material.id}" requires CPU execution for per-particle opacity`,
        );
      return layer;
    }
    const missing =
      !compute || doc.space !== "spatial"
        ? (reason ?? "requires a spatial WebGPU renderer with particleCompute")
        : "compute disabled at " + quality;
    if (!source.fallback)
      throw new DataError(
        file,
        ["layers", index, "source"],
        `layer "${layer.id}" (${quality}) ${missing}, provide a live fallback program`,
      );
    fallbacks.set(layer.id, missing);
    return {
      ...layer,
      source: {
        program: source.fallback,
        fallbackReason: missing,
        ...(source.output && { output: source.output }),
      },
    };
  });
  const selected = compute ? layers.filter((layer) => !portableFlipbook(layer)) : layers;
  return {
    doc: fallbacks.size || selected.length !== layers.length ? { ...doc, layers: selected } : doc,
    fallbacks,
  };
}
