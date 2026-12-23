import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";

/** One set, drawn on a 16 px grid with a 1.4 px round stroke. */
export const PATHS = {
  command: "M3.5 4.5 7 8l-3.5 3.5M8.5 11.5h4",
  entity: "M8 2.2 13 5v6l-5 2.8L3 11V5zM3 5l5 2.8L13 5M8 7.8v6",
  /** Entities below each other, as their list shows them. */
  tree: "M2.5 2.5h4v3h-4zM9.5 6h4v3h-4zM9.5 11h4v3h-4zM4.5 5.5v7h5M4.5 7.5h5",
  prefab: "M8 2 14 8l-6 6-6-6z",
  group: "M2.5 12.5v-9h4l1.5 2h5.5v7z",
  place: "M8 14c3-3.4 4.5-5.6 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 8.4 5 10.6 8 14zM8 5v3M6.5 6.5h3",
  light: "M6 11.5h4M6.5 13.5h3M6 11.5c0-1.6-2-2.4-2-5a4 4 0 0 1 8 0c0 2.6-2 3.4-2 5",
  spotLight: "M6 2.5h4l1 2.5H5zM5 5 2.5 12.5M11 5l2.5 7.5M2.5 12.5a7.5 4 0 0 0 11 0",
  directionalLight:
    "M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1",
  ambientLight: "M2 11.5h12M4.5 11.5a3.5 3.5 0 0 1 7 0M8 3v2.5M3.2 5.8l1.6 1.6M12.8 5.8l-1.6 1.6",
  lightExposure: "M2.5 2.5h11v11h-11zM2.5 13.5 13.5 2.5M4.2 5.3h2.2M5.3 4.2v2.2M9.5 10.7h2.2",
  occluder: "M2.5 2.5h6v6h-6zM8.5 3.5l5 5M8.5 8.5l5 5M3.5 8.5l5 5",
  occluderStroke: "M2.5 9.5 6.5 5.5 11.5 3M3.8 8.2l4 4M6.5 5.5l4.5 4.5M9.5 4l3.8 3.8",
  colliderBox: "M3 3h10v10H3zM3 7.5 7.5 3M8.5 13 13 8.5",
  colliderCircle: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.7 9.5 9.5 2.7M6.5 13.3 13.3 6.5",
  colliderCapsule: "M4.8 5.3a3.2 3.2 0 0 1 6.4 0v5.4a3.2 3.2 0 0 1-6.4 0zM4.8 5.3h6.4M4.8 10.7h6.4",
  colliderPolygon: "M8 2.3 13.5 6.3 11.4 13H4.6L2.5 6.3zM3.1 8.3 8.6 2.8M7.9 13 13 7.9",
  staticGround: "M2 6.5h12M4.5 6.5 2.5 11M8 6.5 6 11M11.5 6.5 9.5 11M14 7.5 12.5 11",
  platform: "M2.5 4.5h11M8 13V7.5M5.5 10 8 7.5 10.5 10",
  trigger: "M3 5.5V3h2.5M10.5 3H13v2.5M13 10.5V13h-2.5M5.5 13H3v-2.5M8.6 4.8 6.2 8.4h3.6L7.4 11.6",
  rigidBody: "M3 3.5h10v9H3zM8 5.8v4.4M6 8.4 8 10.4l2-2",
  area: "M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3M8 5v6M5.8 8.8 8 11l2.2-2.2",
  conveyor:
    "M4.5 5.2h7a2.8 2.8 0 0 1 0 5.6h-7a2.8 2.8 0 0 1 0-5.6zM7.4 6.8 8.8 8 7.4 9.2M4.3 8v.1M11.7 8v.1",
  joint:
    "M4.5 13a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6zM11.5 6.6a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6zM5.8 9.9l4.4-4.4",
  rayCast: "M2.5 8v.1M2.5 8h8.1M8.3 5.7 10.6 8 8.3 10.3M13.5 3v10",
  shapeCast: "M4.5 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM7 8h4M9.1 6 11 8 9.1 10M13.5 3v10",
  character: "M8 2.8a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6zM3.2 13.5a4.8 4.2 0 0 1 9.6 0",
  sprite: "M2.5 3h11v10h-11zM2.5 10.8l3.2-3.2 2.3 2.3 2-2 3.5 3.1M10.5 5.8v.1",
  nineSlice: "M2.2 2.2h11.6v11.6H2.2zM5.4 2.2v11.6M10.6 2.2v11.6M2.2 5.4h11.6M2.2 10.6h11.6",
  tilingSprite: "M2.5 2.5h11v11h-11zM2.5 6.2h11M2.5 9.8h11M6.2 2.5v3.7M9.8 6.2v3.6M6.2 9.8v3.7",
  parallax: "M2 12.5h12M2 9.5l3.5-3 3 2.5 2-1.5 3.5 2M3 4.5h4M10 3.5h3.5",
  polygon: "M8 2.2 13.5 6.2 11.4 13H4.6L2.5 6.2zM8 5.2 10.6 7.1 9.6 10.3H6.4L5.4 7.1z",
  primitiveRect:
    "M2.5 4.5a1.5 1.5 0 0 1 1.5-1.5h8a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z",
  primitiveEllipse: "M8 3.8a5.8 4.2 0 1 0 0 8.4 5.8 4.2 0 1 0 0-8.4z",
  mesh: "M8 2.2 13.5 6.5 11.2 13.2H4.8L2.5 6.5zM8 2.2 4.8 13.2M8 2.2 11.2 13.2M2.5 6.5h11",
  skinnedMesh: "M2.8 5 8 2.3 13.2 5 11.7 13.2H4.3zM8 5.2 6.2 8 8 10.8 9.8 8z",
  line: "M2.5 12 6 5.5 10 10.5 13.5 4",
  text: "M3.5 4.2V3h9v1.2M8 3v10M6 13h4",
  tileLayer: "M2.5 2.5h4.8v4.8H2.5zM8.7 2.5h4.8v4.8H8.7zM2.5 8.7h4.8v4.8H2.5zM8.7 8.7h4.8v4.8H8.7z",
  particles:
    "M6.5 3.5C6.9 6 7.5 6.6 10 7 7.5 7.4 6.9 8 6.5 10.5 6.1 8 5.5 7.4 3 7 5.5 6.6 6.1 6 6.5 3.5zM12 2.5v2.6M10.7 3.8h2.6M11.5 10.5v3M10 12h3",
  audioSource: "M2.5 6v4H5l3.5 3V3L5 6zM10.5 6a3 3 0 0 1 0 4M12.3 4.2a5.5 5.5 0 0 1 0 7.6",
  audioListener:
    "M3 9.5V8a5 5 0 0 1 10 0v1.5M2.5 9.5h2.5v3.8H3.5a1 1 0 0 1-1-1zM11 9.5h2.5v2.8a1 1 0 0 1-1 1H11z",
  camera: "M2 4.8h8v6.4H2zM10 7.2 14 5v6l-4-2.2",
  cameraZone:
    "M2.5 5.2V2.5h2.7M10.8 2.5h2.7v2.7M13.5 10.8v2.7h-2.7M5.2 13.5H2.5v-2.7M4.8 6.2h4.2v3.6H4.8zM9 7.3l2.2-1.2v3.8L9 8.7",
  cameraTarget:
    "M8 4.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6zM8 2v1.8M8 12.2V14M2 8h1.8M12.2 8H14M8 8v.1",
  visibility:
    "M2 8c1.7-2.8 3.8-4 6-4s4.3 1.2 6 4c-1.7 2.8-3.8 4-6 4s-4.3-1.2-6-4zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z",
  navObstacle:
    "M5.5 9h3.8v3.8H5.5zM2.5 12.5V7.5a4.8 4.8 0 0 1 9.6 0V10M10.4 8.4 12.1 10.2 13.8 8.4",
  navLink:
    "M3.5 13a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12.5 13a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM3.5 10C4.2 3.2 11.8 3.2 12.5 10M7.4 3.4 9.2 4.9 7.4 6.4",
  navAgent: "M3 8.2 13.5 2.5 9.8 13.5 7.8 9z",
  path: "M3.5 14a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12.5 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5 12.5C9.5 12.5 6.5 3.5 11 3.5M8 8v.1",
  bone: "M4 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5 11 7.5 6 13 3 10 8.5z",
  animation: "M2.5 3.5h11v9h-11zM6.8 5.8 10.4 8l-3.6 2.2z",
  aiAgent: "M8 2.5v2.8M3.5 5.3h9v7.7h-9zM6.2 9v.1M9.8 9v.1",
  timer: "M6.5 2h3M8 2v2M8 4a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM8 9l2.4-2.2",
  /** Names with their values. */
  components: "M2.5 4h2M6.5 4h7M2.5 8h2M6.5 8h7M2.5 12h2M6.5 12h7",
  settings: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11M5.5 3v3M10.5 6.5v3M6.5 10v3",
  scene: "M2.5 6h11v7.5h-11zM2.5 6l.8-3h10.2l-.8 3M6 3 5.2 6M9.8 3 9 6",
  history: "M8 4.5V8l2.5 1.5M2.6 6.2A5.7 5.7 0 1 1 2.3 8M2.3 3.2v3h3",
  problem: "M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1",
  search: "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3 13.5 13.5",
  save: "M3 3h8l2 2v8H3zM5.5 3v3h4V3M5 13V9h6v4",
  undo: "M5.5 3 2.5 6l3 3M2.5 6H10a3.5 3.5 0 0 1 0 7H7",
  redo: "M10.5 3l3 3-3 3M13.5 6H6a3.5 3.5 0 0 0 0 7h3",
  /** Back to how it came. */
  reset: "M3 8a5 5 0 1 0 1.6-3.7M3 2.5v3h3",
  plus: "M8 3v10M3 8h10",
  edit: "M3 13l.8-3L11 2.8 13.2 5 6 12.2z",
  marquee: "M3 3h3M10 3h3v3M13 10v3h-3M6 13H3v-3M3 6V3M8 3v.1M8 13v.1M3 8h.1M13 8h.1",
  bucket: "M7 2.5 12.5 8 7.5 13 2.5 8zM4 8h7.5M13.5 10.5c.8 1.2.8 2.3 0 2.5-.9-.2-.9-1.3 0-2.5",
  eyedropper: "M3 13l1-3 5-5 2 2-5 5zM8 4l4 4M10 6l1.8-1.8a1.2 1.2 0 0 0-1.7-1.7L8.3 4.3",
  eraser: "M6 13 2.5 9.5 9 3l4.5 4.5L8 13zM5.5 6.5 10 11M8 13h5.5",
  help: "M8 14.25a6.25 6.25 0 1 0 0-12.5 6.25 6.25 0 1 0 0 12.5zM6 6a2 2 0 1 1 3.3 1.5C8.5 8 8 8.3 8 9.1M8 11.5v.1",
  brush:
    "M8.8 9.2 13.4 4.6a1.4 1.4 0 0 0-2-2L6.8 7.2zM6.8 7.2c-1.8.6-2.4 2.1-2.5 3.6-.1 1-.8 1.9-1.8 2.4 2.5.4 5.5-.4 6.3-4",
  copy: "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3",
  cut: "M4 13.5a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6zM12 13.5a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6zM5 10.2 11 2.5M11 10.2 5 2.5",
  paste: "M5.5 3.5h-2v10h9v-10h-2M5.5 2.5h5v2.5h-5z",
  duplicate: "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3M9.5 7.5v4M7.5 9.5h4",
  trash: "M3 4.5h10M6 4.5v-2h4v2M4.5 4.5l.6 9h5.8l.6-9",
  frame: "M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3M6.5 6.5h3v3h-3z",
  selectAll: "M3 3h10v10H3zM5.5 8.2 7.2 10l3.5-4",
  close: "M4 4l8 8M12 4l-8 8",
  chevron: "M6 4l4 4-4 4",
  down: "M4 6l4 4 4-4",
  back: "M10 3.5 5.5 8l4.5 4.5",
  forward: "M6 3.5 10.5 8 6 12.5",
  /** The diamond is the prefab: a value goes up into it. */
  apply: "M8 1.5 11 4.5 8 7.5 5 4.5zM8 14.5v-5M5.7 11.8 8 9.5l2.3 2.3",
  open: "M7 3h5.5v10H7M2.5 8h7M6.8 5.3 9.5 8l-2.7 2.7",
  link: "M6.5 9.5l3-3M7 4.8l1.3-1.3a3 3 0 0 1 4.2 4.2L11.2 9M9 11.2l-1.3 1.3a3 3 0 0 1-4.2-4.2L4.8 7",
  unlink:
    "M7 4.8l1.3-1.3a3 3 0 0 1 4.2 4.2L11.2 9M9 11.2l-1.3 1.3a3 3 0 0 1-4.2-4.2L4.8 7M3 3l10 10",
  /** Has no effect. */
  idle: "M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM4.2 4.2l7.6 7.6",
  info: "M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8 7.3v3.4M8 5.2v.1",
  lock: "M4 7.5h8v5.5H4zM5.5 7.5V5.2a2.5 2.5 0 0 1 5 0v2.3",
  theme:
    "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 2.5v11M8 5.6 11 3.5M8 8.6 12.7 5.3M8 11.6 13.4 7.8",
  play: "M5 3.2 12.5 8 5 12.8z",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  step: "M4 3.5 10 8l-6 4.5zM12.5 3.5v9",
  /** From the beginning. */
  playFromStart: "M3.5 3.5v9M6 3.2 13 8l-7 4.8z",
  stop: "M4 4h8v8H4z",
  timeline: "M2 8h12M6 5.5v5M2 5.5v5M14 5.5v5",
  select: "M3.5 2.5 12.5 7l-4 1.5L7 12.5z",
  move: "M8 2v12M2 8h12M6.3 3.7 8 2l1.7 1.7M6.3 12.3 8 14l1.7-1.7M3.7 6.3 2 8l1.7 1.7M12.3 6.3 14 8l-1.7 1.7",
  rotate: "M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3",
  scale: "M3 13h5M3 13V8M3 13 13 3M13 3H8M13 3v5",
  grid: "M5.5 2.5v11M10.5 2.5v11M2.5 5.5h11M2.5 10.5h11",
  check: "M3.5 8.5 6.5 11.5 12.5 4.5",
  minus: "M4 8h8",
  layout: "M2.5 3h11v10h-11zM6 3v10M6 9.5h7.5",
  more: "M3.5 8v.01M8 8v.01M12.5 8v.01",
  pin: "M6 2.5h4M6.7 2.5v4L4.5 9h7L9.3 6.5v-4M8 9v4.5",
  window: "M6.5 3H3v10h10V9.5M9 3h4v4M13 3 7.5 8.5",
  dockLeft: "M2.5 3h11v10h-11zM6 3v10",
  dockRight: "M2.5 3h11v10h-11zM10 3v10",
  dockBottom: "M2.5 3h11v10h-11zM2.5 9.5h11",
  /** One place becomes two: they move apart from a new line. */
  split:
    "M2.5 2.5h11v11h-11zM2.5 8h11M8 6.5V4.5M6.8 5.7 8 4.5l1.2 1.2M8 9.5v2M6.8 10.3 8 11.5l1.2-1.2",
  /** Two places become one: they move together. */
  merge: "M2.5 2.5h11v11h-11zM8 4.5v2.5M6.8 5.8 8 7l1.2-1.2M8 11.5V9M6.8 10.2 8 9l1.2 1.2",
  snap: "M4 2.5v5.5a4 4 0 0 0 8 0V2.5M2.5 5.5h3M10.5 5.5h3",
  code: "M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3 7 13",
  file: "M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3",
  git: "M5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM11 5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 6.5v4M5 10.5c0-2.5 6-1 6-2.5",
  services: "M2.5 3.2h11v4h-11zM2.5 8.8h11v4h-11zM5 5.2h.1M5 10.8h.1M8.5 5.2h2.5M8.5 10.8h2.5",
} as const;

export type IconName = keyof typeof PATHS;

/** One of the set, or the path of a new one for the same grid and stroke. */
export type IconSource = IconName | { readonly path: string };

const styles = stylex.create({
  icon: { flexShrink: 0 },
});

export function Icon({
  name,
  size = 16,
  style,
}: {
  readonly name: IconSource;
  readonly size?: number;
  readonly style?: StyleXStyles;
}) {
  return (
    <svg
      {...stylex.props(styles.icon, style)}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      // Small ones keep the same weight, or they would look dim.
      strokeWidth={Math.max(1.4, (1.4 * 16) / size)}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={typeof name === "string" ? PATHS[name] : name.path} />
    </svg>
  );
}
