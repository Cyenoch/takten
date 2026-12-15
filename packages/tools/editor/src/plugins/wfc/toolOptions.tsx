import { t, useStore, useUi } from "../../client/api";
import { IconButton } from "../../ui";
import type { Generator, Mode } from "./generator";

export const MODES: readonly {
  readonly id: Mode;
  readonly shortcut: string;
  readonly path: string;
}[] = [
  {
    id: "region",
    shortcut: "S",
    path: "M3 3h3M10 3h3v3M13 10v3h-3M6 13H3v-3M3 6V3M8 3v.1M8 13v.1M3 8h.1M13 8h.1",
  },
  { id: "keep", shortcut: "K", path: "M4 7.5h8v6H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5" },
  {
    id: "why",
    shortcut: "I",
    // A tile under a magnifying glass.
    path: "M6.5 12.5h-4v-10h10v4M12.8 10.4a2.4 2.4 0 1 1-4.8 0 2.4 2.4 0 0 1 4.8 0M12.2 12.2l2 2",
  },
];

/** One of the things that the pointer does. `isOn` is false while another tool is active. */
export function ModeButton({
  generator,
  id,
  isOn = true,
}: {
  readonly generator: Generator;
  readonly id: Mode;
  readonly isOn?: boolean;
}) {
  const mode = useStore(generator.store, (s) => s.mode);
  useStore(generator.store, (s) => s.chosen);
  useStore(generator.store, (s) => s.applied);
  useUi((s) => s.selection);
  const { path, shortcut } = MODES.find((other) => other.id === id) as (typeof MODES)[number];
  const isBlocked = id === "why" && !generator.explainable;
  const title = t.wfc.mode[id];
  return (
    <IconButton
      icon={{ path }}
      label={isBlocked ? t.wfc.blocked(title, t.wfc.nothingMade) : title}
      shortcut={shortcut}
      pressed={isOn && mode === id}
      disabled={isBlocked}
      onClick={() => generator.setMode(id)}
    />
  );
}

/** What the pointer does, in the bar of the viewport. */
export const toolOptions = (generator: Generator) =>
  function WfcToolOptions() {
    return MODES.map(({ id }) => <ModeButton key={id} generator={generator} id={id} />);
  };
