import { own } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useRef, type KeyboardEvent } from "react";

import { t, useDocument, useEditor, useStore, type FieldControlProps } from "../../client/api";
import { Button, IconButton, Popover, Tooltip } from "../../ui";
import { color, radius, space } from "../../ui/tokens.stylex";
import { ANCHOR_PLACES, anchorPlaceIndex } from "./model";

/** Nine dots on a 16 px grid, matching the 3x3 anchor selector. */
export const GRID_ICON = {
  path: "M3.5 3.5h.01M8 3.5h.01M12.5 3.5h.01M3.5 8h.01M8 8h.01M12.5 8h.01M3.5 12.5h.01M8 12.5h.01M12.5 12.5h.01",
} as const;

const styles = stylex.create({
  popup: {
    minWidth: 0,
    padding: space.m,
  },
  grid: {
    display: "grid",
    gridTemplateColumns: "repeat(3, 24px)",
    gridTemplateRows: "repeat(3, 24px)",
    gap: space.xs,
    padding: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  cell: {
    width: 24,
    height: 24,
    paddingInline: 0,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.muted,
  },
  activeDot: {
    width: 8,
    height: 8,
    backgroundColor: color.accent,
  },
});

const DEFAULT_ANCHOR = 0.5;

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Small nine-place selector placed at the end of the anchor row in the inspector. */
export function AnchorControl({ component, entities, set }: FieldControlProps) {
  const editor = useEditor();
  const open = useDocument();
  useStore(editor.pose, (state) =>
    entities
      .map((id) => {
        const fields = state.values.get(id)?.[component];
        return `${fields?.["anchorX"] ?? ""}:${fields?.["anchorY"] ?? ""}`;
      })
      .join(","),
  );
  const gridRef = useRef<HTMLDivElement>(null);

  let active = -1;
  if (open.kind === "ok" && entities.length > 0) {
    const type = editor.registry.get(component);
    const defaultX = numberOr(type?.fields.get("anchorX")?.default, DEFAULT_ANCHOR);
    const defaultY = numberOr(type?.fields.get("anchorY")?.default, DEFAULT_ANCHOR);
    const read = (id: string) => {
      const fields = own(open.resolved.entities.get(id)?.components ?? {}, component);
      return {
        x: numberOr(fields?.["anchorX"], defaultX),
        y: numberOr(fields?.["anchorY"], defaultY),
      };
    };
    const [first, ...rest] = entities.map(read);
    if (
      first &&
      rest.every(
        (other) => Math.abs(other.x - first.x) <= 1e-4 && Math.abs(other.y - first.y) <= 1e-4,
      )
    ) {
      active = anchorPlaceIndex(first.x, first.y);
    }
  }

  const moveFocus = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const step =
      event.key === "ArrowRight"
        ? 1
        : event.key === "ArrowLeft"
          ? -1
          : event.key === "ArrowDown"
            ? 3
            : event.key === "ArrowUp"
              ? -3
              : 0;
    if (step === 0) return;
    const col = index % 3;
    if ((step === 1 && col === 2) || (step === -1 && col === 0)) return;
    const next = index + step;
    if (next < 0 || next >= ANCHOR_PLACES.length) return;
    event.preventDefault();
    gridRef.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };

  return (
    <Popover
      label={t.anchor.presets}
      style={styles.popup}
      trigger={<IconButton small icon={GRID_ICON} label={t.anchor.presets} />}
    >
      {(close) => (
        <div ref={gridRef} {...stylex.props(styles.grid)}>
          {ANCHOR_PLACES.map((place) => {
            const label = t.anchor.places[place.index] as string;
            const isSelected = active === place.index;
            return (
              <Tooltip key={place.index} text={label}>
                <Button
                  look="quiet"
                  pressed={isSelected}
                  aria-label={label}
                  style={styles.cell}
                  onKeyDown={(event) => moveFocus(place.index, event)}
                  onClick={() => {
                    set({ anchorX: place.x, anchorY: place.y });
                    close();
                  }}
                >
                  <span {...stylex.props(styles.dot, isSelected && styles.activeDot)} />
                </Button>
              </Tooltip>
            );
          })}
        </div>
      )}
    </Popover>
  );
}
