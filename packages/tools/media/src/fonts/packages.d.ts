declare module "subset-font" {
  /** The part of https://github.com/papandreou/subset-font that is used here; the package has no types. */
  export default function subsetFont(
    font: Buffer,
    text: string,
    options: {
      readonly targetFormat: "sfnt" | "woff2";
      readonly keepFeatures: readonly string[];
      readonly dropTables: readonly string[];
      readonly variationAxes?: Readonly<Record<string, number>>;
    },
  ): Promise<Buffer>;
}

declare module "fontverter" {
  /** The types that https://github.com/papandreou/fontverter ships are not a module. */
  export function convert(font: Buffer, format: "sfnt" | "woff2"): Promise<Buffer>;
}
