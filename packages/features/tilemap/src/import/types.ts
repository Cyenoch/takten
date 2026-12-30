/** What an importer could not convert, or converted to something else. Show these to whoever runs the import. */
export interface ImportIssue {
  /** File, map, layer or tile. */
  readonly where: string;
  readonly message: string;
  /** How often it happened there. */
  readonly count: number;
}

/** Source rectangles in row-major order. Without rectangles, use the complete source image. */
export interface AtlasBake {
  readonly images: readonly string[];
  readonly frames?: readonly {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }[];
  readonly columns?: number;
  readonly colorKey?: string;
}

/** What both imports take. */
export interface ImportOptions {
  /** A tools-only rasterizer. Returns a native texture path for the requested pixels. */
  readonly bakeAtlas?: (request: AtlasBake) => string;
  /** The asset path for an image resolved against the file that names it. */
  readonly texture?: (path: string) => string;
  /**
   * The documents of an earlier import as they are now, by path. What belongs to the editor is taken over from them,
   * see "Importing again" in the README, and sources keep their numbers.
   */
  readonly previous?: Readonly<Record<string, string>>;
  /**
   * How many cells the layers of one map may have together, also empty ones. A small file can claim any size, so larger
   * maps are refused before memory is set aside for them. Default 4,194,304: 2048x2048 in one layer.
   */
  readonly maxCells?: number;
  /** How many layers one map may have, with groups and those that stacked tiles of LDtk become. Default 256. */
  readonly maxLayers?: number;
}

export interface ImportResult {
  /** Text of every `*.tileset.json` and `*.tilemap.json` file by path, ready to be written. */
  readonly documents: Readonly<Record<string, string>>;
  readonly maps: readonly ImportedMap[];
  /** Conversion receipt for the provided source set, before any files are published. */
  readonly coverage: {
    readonly version: 1;
    readonly status: "exact" | "converted" | "blocked";
    readonly sources: readonly string[];
    readonly conversions: readonly ImportIssue[];
    readonly differences: readonly ImportIssue[];
  };
  readonly issues: readonly ImportIssue[];
  /** What the editor had added to something that is not there any more. It is gone once the documents are written. */
  readonly lost: readonly ImportIssue[];
}

/** The contents of the object sidecar, including source-space visuals. */
export interface ImportedMap {
  readonly region?: string;
  readonly visuals?: readonly {
    readonly layer: string;
    readonly layersBelow: number;
    readonly offset: readonly [number, number];
    readonly parallax: readonly [number, number];
    readonly origin: readonly [number, number];
    readonly blend: string;
    readonly visible: boolean;
    readonly tint: number;
    readonly image?: string;
    readonly repeat?: readonly [boolean, boolean];
  }[];
  readonly backgroundImage?: string;
  readonly backgroundPlacement?: unknown;
  readonly name: string;
  /** Its document, or undefined when it has no tile layers. */
  readonly path: string | undefined;
  /** Top left corner of a level in its world, in pixels. */
  readonly x: number;
  readonly y: number;
  /** Size in pixels, 0 for infinite maps. */
  readonly width: number;
  readonly height: number;
  /** Depth of a level in its world. */
  readonly depth: number;
  /** "#rrggbb" or "#rrggbbaa". */
  readonly background: string | undefined;
  /** Custom properties of the map. */
  readonly data: ImportedData;
  /** Custom properties of tile and object layers that have some, by layer name. */
  readonly layerData: Readonly<Record<string, ImportedData>>;
  /** Back to front. */
  readonly objects: readonly ImportedObject[];
}

export type ImportedData = Readonly<Record<string, unknown>>;

/** An object or entity. Positions are pixels in the space of the map's tile layers, y down. */
export interface ImportedObject {
  readonly template?: string;
  readonly art?: unknown;
  readonly pivot?: readonly [number, number];
  readonly layer: string;
  /** How many tile layers of the document are behind it. */
  readonly layersBelow: number;
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly shape: "rectangle" | "ellipse" | "point" | "polygon" | "polyline" | "tile";
  /** Centre of rectangles, ellipses and tiles; the origin of `points` otherwise. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Radians, clockwise on screen, around (x, y). */
  readonly rotation: number;
  /** x0, y0, x1, y1, ... relative to (x, y), before the rotation. */
  readonly points: readonly number[];
  /** The tile it shows, as maps write it ("1:4,2"), or "". */
  readonly tile: string;
  readonly visible: boolean;
  /** 0xRRGGBBAA, with the opacity of its layer. */
  readonly tint: number;
  readonly data: ImportedData;
}
