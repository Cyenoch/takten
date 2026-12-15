export const anchor = {
  title: "Anchor",
  presets: "Anchor Presets",
  done: "Exit Anchor Tool",
  places: [
    "Top Left",
    "Top Center",
    "Top Right",
    "Middle Left",
    "Center",
    "Middle Right",
    "Bottom Left",
    "Bottom Center",
    "Bottom Right",
  ] as const,
} as const;

/** Names of its commands and drags. */
export const anchorCommands = {
  "anchor.set": "Set anchor",
} as const;
