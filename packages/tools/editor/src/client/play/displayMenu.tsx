import { Debug } from "@takten/debug";
import { Render } from "@takten/render";
import * as stylex from "@stylexjs/stylex";
import { Fragment, useState } from "react";

import { UI_DEBUG_OVERLAY_ITEMS } from "../../plugins/uiInspector/overlay";

import { Button, CheckboxRow, Icon, Popover, Select, shared, Toolbar } from "../../ui";
import { color, radius, space } from "../../ui/tokens.stylex";
import { useEditor } from "../hooks";
import type { WorkspaceState } from "../layout/workspace";
import { t } from "../messages";
import { useStore } from "../store";
import type { PlayService } from "./plugin";
import type { PlayRun } from "./run";

const styles = stylex.create({
  bar: {
    position: "absolute",
    top: space.l,
    padding: space.xs,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    boxShadow: color.shadow,
  },
  from: (left: number, right: number) => ({
    insetInlineStart: left,
    maxWidth: `calc(100% - ${left + right}px)`,
  }),
  button: { paddingInline: space.m },
  popup: { minWidth: 160, padding: space.l },
  list: { display: "grid", gap: space.xs },
  divider: { height: 1, marginBlock: space.s, backgroundColor: color.line },
  heading: { paddingInline: 0, paddingTop: space.xs },
  subList: { display: "grid", gap: space.xs, paddingInlineStart: space.xl },
});

function layerTitle(name: string): string {
  if (name === "ui") return "UI";
  return t.play.layers[name] ?? name;
}

function DisplayList({ run, onChange }: { readonly run: PlayRun; onChange(): void }) {
  const debug = run.app.tryGet(Debug);
  const render = run.app.tryGet(Render);
  const layers = debug ? debug.layers.filter((layer) => layer.parts.draw !== undefined) : [];
  const channels = render ? [...render.debug.channels] : [];
  const uiDebug = run.uiDebug;
  return (
    <div {...stylex.props(styles.list)}>
      {layers.map((layer) => (
        <Fragment key={layer.name}>
          <CheckboxRow
            label={layerTitle(layer.name)}
            checked={layer.enabled}
            onChange={(on) => {
              layer.enabled = on;
              onChange();
            }}
          />
          {layer.name === "ui" && uiDebug && (
            <div {...stylex.props(styles.subList)}>
              {UI_DEBUG_OVERLAY_ITEMS.map((item) => (
                <CheckboxRow
                  key={item.key}
                  label={item.label}
                  checked={uiDebug.overlays[item.key]}
                  onChange={(on) => {
                    uiDebug.setOverlay(item.key, on);
                    onChange();
                  }}
                />
              ))}
            </div>
          )}
        </Fragment>
      ))}
      {channels.length > 0 && (
        <>
          {layers.length > 0 && <div {...stylex.props(styles.divider)} />}
          <div {...stylex.props(shared.groupLabel, styles.heading)}>{t.play.channels}</div>
          {channels.map(([name, channel]) => (
            <CheckboxRow
              key={name}
              label={name}
              checked={channel.enabled}
              onChange={(on) => {
                channel.enabled = on;
                onChange();
              }}
            />
          ))}
        </>
      )}
    </div>
  );
}

const TOOLBAR_EDGE_GAP = 8;

/**
 * Horizontal inset and trailing clearance for `DisplayMenu`.
 * Uses scaled `regions[side].size` to match `<Float>` in `client/layout/regions.tsx`.
 */
export const displayMenuLeft = (state: Pick<WorkspaceState, "floats" | "regions">): number =>
  (state.floats.left === undefined ? 0 : Math.max(0, state.regions.left.size)) + TOOLBAR_EDGE_GAP;

export const displayMenuRight = (state: Pick<WorkspaceState, "floats" | "regions">): number =>
  (state.floats.right === undefined ? 0 : Math.max(0, state.regions.right.size)) + TOOLBAR_EDGE_GAP;

/** Switches for debug layers drawn over the running game, at the top-left of the canvas. */
export function DisplayMenu({
  run,
  play,
}: {
  readonly run: PlayRun;
  readonly play: Pick<PlayService, "viewportFit" | "setViewportFit">;
}) {
  const editor = useEditor();
  const [, bump] = useState(0);
  const left = useStore(editor.workspace, displayMenuLeft);
  const right = useStore(editor.workspace, displayMenuRight);
  const debug = run.app.tryGet(Debug);
  const layers = debug ? debug.layers.filter((layer) => layer.parts.draw !== undefined) : [];
  const fit = useStore(play.viewportFit, (state) => state.mode);
  const active = layers.filter((layer) => layer.enabled).length;
  return (
    <Toolbar label={t.play.display} style={[styles.bar, styles.from(left, right)]}>
      <Popover
        label={t.play.display}
        style={styles.popup}
        trigger={
          <Button look="quiet" icon="visibility" pressed={active > 0} style={styles.button}>
            {t.play.display}
            <Icon name="down" size={12} />
          </Button>
        }
      >
        {() => (
          <div {...stylex.props(styles.list)}>
            <Select
              label={t.play.viewportFit}
              value={fit}
              items={[
                { value: "fit-16-9", title: t.play.fit16by9 },
                { value: "fill", title: t.play.fill },
              ]}
              onChange={(next) => play.setViewportFit(next)}
            />
            <DisplayList run={run} onChange={() => bump((n) => n + 1)} />
          </div>
        )}
      </Popover>
    </Toolbar>
  );
}
