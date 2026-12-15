import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";

import {
  resolveFileIcon,
  type FileIconGlyph,
  type FileIconSpec,
  type PaletteTone,
} from "./fileIconModel";
import { PATHS, type IconSource } from "./icon";
import { palette } from "./tokens.stylex";

const TSX_ORBIT_PATH =
  "M8 6.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4zM8 3.2c3.2 0 5.6 2.1 5.6 4.8S11.2 12.8 8 12.8 2.4 10.7 2.4 8 4.8 3.2 8 3.2zM4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6";
const TABLE_GRID_PATH = "M2.5 3h11v10h-11zM2.5 6.5h11M2.5 10h11M6.5 3v10";
const ATLAS_PATH = "M2.2 2.2h11.6v11.6H2.2zM2.2 7.5h11.6M8 2.2v5.3M6 7.5v6.3";
const SHADER_PATH = "M8 2.2 13.5 8 8 13.8 2.5 8zM8 2.2v11.6M8 8h5.5";
const CSS_HASH_PATH = "M5.5 2.5 4 13.5M12 2.5 10.5 13.5M2.5 6h11.5M2 10h11.5";

const FILE_ICON_PATHS: Readonly<Record<FileIconGlyph, string>> = {
  folderClosed:
    "M2 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.3 1.5h5.2a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z",
  folderOpen:
    "M2 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.3 1.5h4.9a1 1 0 0 1 1 1V7M2.1 12.1 3.3 7h10.8l-1.2 5.1a1 1 0 0 1-1 .9H3.1a1 1 0 0 1-1-.9z",
  taktenConfig:
    "M2.8 3h10.4a.8.8 0 0 1 .8.8v8.4a.8.8 0 0 1-.8.8H2.8a.8.8 0 0 1-.8-.8V3.8a.8.8 0 0 1 .8-.8zM5 6h6M8 6v5",
  scene: PATHS.scene,
  prefab: PATHS.prefab,
  table: TABLE_GRID_PATH,
  i18n: "M3 3.5h10v7H7.5L4.5 13v-2.5H3zM6 7h4",
  tilemap: PATHS.tileLayer,
  tileset: PATHS.tilingSprite,
  particle: PATHS.particles,
  animation: PATHS.animation,
  stateMachine: "M2.5 3h4v4h-4zM9.5 9h4v4h-4zM6.5 5h5v4M9.8 7.4 11.5 9l1.7-1.6",
  skin: PATHS.skinnedMesh,
  path: PATHS.path,
  wfc: "M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9.5 11.2h3.5M11.2 9.5v3.5",
  curve: PATHS.line,
  gradient: "M2.5 4h11v8h-11zM6 4v8M9 4v8M11.5 4v8",
  shader: SHADER_PATH,
  shape: PATHS.polygon,
  mesh: PATHS.mesh,
  behaviorTree: PATHS.aiAgent,
  atlas: ATLAS_PATH,
  sprite: PATHS.sprite,
  ts: "M3 5h5.2M5.6 5v6.5M12.8 6.4c-.5-.9-2.2-1-2.8-.1-.5.8.1 1.6 1.3 1.9 1.3.3 1.9 1.1 1.4 2-.6 1-2.5 1.1-3.2.1",
  tsx: TSX_ORBIT_PATH,
  js: "M6.6 5v4.6a1.7 1.7 0 0 1-3.4 0M12.8 6.4c-.5-.9-2.2-1-2.8-.1-.5.8.1 1.6 1.3 1.9 1.3.3 1.9 1.1 1.4 2-.6 1-2.5 1.1-3.2.1",
  jsx: TSX_ORBIT_PATH,
  tsDecl: "M3 3h10v10H3zM5.5 5.8h2.2a2.2 2.2 0 0 1 0 4.4H5.5z",
  tsConfig:
    "M3 3h10v10H3zM5.2 6.2h3.6M7 6.2v4.3M11.4 7.3c-.4-.5-1.4-.5-1.7.1-.3.5.1 1 .8 1.2.8.2 1.1.7.8 1.3-.3.6-1.4.6-1.9 0",
  test: "M6 2.5h4M7 2.5v3.2L3.8 12a1 1 0 0 0 .9 1.5h6.6a1 1 0 0 0 .9-1.5L9 5.7V2.5M5.2 9.5h5.6",
  json: "M5.5 3c-1.5 0-1.5 1-1.5 2.2v1.3c0 .9-.6 1.5-1.5 1.5.9 0 1.5.6 1.5 1.5v1.3c0 1.2 0 2.2 1.5 2.2M10.5 3c1.5 0 1.5 1 1.5 2.2v1.3c0 .9.6 1.5 1.5 1.5-.9 0-1.5.6-1.5 1.5v1.3c0 1.2 0 2.2-1.5 2.2",
  schema:
    "M5.5 3.5c-1.5 0-1.5 1-1.5 2v1.2c0 .8-.5 1.3-1.3 1.3.8 0 1.3.5 1.3 1.3v1.2c0 1 0 2 1.5 2M10.5 3.5c1.5 0 1.5 1 1.5 2v1.2c0 .8.5 1.3 1.3 1.3-.8 0-1.3.5-1.3 1.3v1.2c0 1 0 2-1.5 2M7 8h2",
  markdown: "M2.5 11.5v-7l3.2 3.5L9 4.5v7M12.2 4.5v7M10.4 9.7 12.2 11.5 14 9.7",
  css: CSS_HASH_PATH,
  html: PATHS.code,
  config: "M3 4h10M3 8h7M3 12h10M12.2 6.8v2.4M11 8h2.4",
  env: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11M5.5 3v3M10.5 6.5v3M6.5 10v3",
  sql: "M3.5 4.5c0-1.1 2-2 4.5-2s4.5.9 4.5 2-2 2-4.5 2-4.5-.9-4.5-2zM3.5 4.5v7c0 1.1 2 2 4.5 2s4.5-.9 4.5-2v-7M3.5 8c0 1.1 2 2 4.5 2s4.5-.9 4.5-2",
  wasm: "M2.5 3.5h3.5a2 2 0 0 0 4 0h3.5v9h-11zM5 8l1.2 2.5L7.5 8l1.3 2.5L10 8",
  shell: PATHS.command,
  git: PATHS.git,
  package: "M8 2.2 13 5v6l-5 2.8L3 11V5zM3 5l5 2.8L13 5M8 7.8v6",
  lock: PATHS.lock,
  docker: "M2.5 9h11c-.4 2.5-2.2 4-5.5 4S3 11.5 2.5 9zM5 6.5h2v2H5zM8 6.5h2v2H8zM8 4h2v2.5H8z",
  image: PATHS.sprite,
  svg: "M3.5 12.5 8 3.5l4.5 9M5.2 9.5h5.6M3.5 12.5h.1M12.5 12.5h.1M8 3.5h.1",
  audio: PATHS.audioSource,
  font: PATHS.text,
  text: "M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 7.5h5M5.5 10h3.5",
  file: PATHS.file,
};

const styles = stylex.create({
  icon: { flexShrink: 0 },
});

const toneStyles = stylex.create({
  blue: { color: palette.blue },
  lavender: { color: palette.lavender },
  sapphire: { color: palette.sapphire },
  sky: { color: palette.sky },
  teal: { color: palette.teal },
  green: { color: palette.green },
  yellow: { color: palette.yellow },
  peach: { color: palette.peach },
  red: { color: palette.red },
  maroon: { color: palette.maroon },
  pink: { color: palette.pink },
  mauve: { color: palette.mauve },
  flamingo: { color: palette.flamingo },
  rosewater: { color: palette.rosewater },
  muted: { color: palette.muted },
});

export interface FileIconProps {
  readonly path: string;
  readonly isDir?: boolean;
  readonly open?: boolean;
  readonly size?: number;
  readonly fallbackIcon?: IconSource | undefined;
  readonly style?: StyleXStyles;
}

/** Renders a 16x16 stroke file/folder icon tinted with Catppuccin palette tokens. */
export function FileIcon({ path, isDir, open, size = 16, fallbackIcon, style }: FileIconProps) {
  const spec = resolveFileIcon(
    path,
    isDir !== undefined || open !== undefined
      ? {
          ...(isDir !== undefined ? { isDir } : {}),
          ...(open !== undefined ? { open } : {}),
        }
      : undefined,
  );
  const pathData =
    spec.glyph === "file" && fallbackIcon !== undefined
      ? typeof fallbackIcon === "string"
        ? PATHS[fallbackIcon]
        : fallbackIcon.path
      : FILE_ICON_PATHS[spec.glyph];

  return (
    <svg
      {...stylex.props(styles.icon, toneStyles[spec.tone], style)}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={Math.max(1.4, (1.4 * 16) / size)}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-file-icon={spec.glyph}
      data-file-tone={spec.tone}
      aria-hidden
    >
      <path d={pathData} />
    </svg>
  );
}

export type { FileIconGlyph, FileIconSpec, PaletteTone };
