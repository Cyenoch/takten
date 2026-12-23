import { Debug } from "@takten/debug";
import { Render } from "@takten/render";
import * as stylex from "@stylexjs/stylex";
import { Fragment, useState } from "react";

import { UI_DEBUG_OVERLAY_ITEMS } from "../../plugins/uiInspector/overlay";

import { CheckboxRow, IconButton, Popover, Select, shared } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import { t } from "../messages";
import { useStore } from "../store";
import type { PlayService } from "./plugin";
import type { PlayRun } from "./run";

const styles = stylex.create({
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
  const inspector = run.physicsInspector;
  const navigation = run.navigationInspector;
  return (
    <div {...stylex.props(styles.list)}>
      {inspector && (
        <CheckboxRow
          label="3D Physics"
          checked={inspector.enabled}
          onChange={(on) => {
            inspector.enabled = on;
            onChange();
          }}
        />
      )}
      {navigation && (
        <CheckboxRow
          label="3D Navigation"
          checked={navigation.state.enabled}
          onChange={(enabled) => {
            navigation.set({ enabled });
            onChange();
          }}
        />
      )}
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

export function DisplayMenu({
  run,
  play,
}: {
  readonly run: PlayRun;
  readonly play: Pick<PlayService, "viewportFit" | "setViewportFit">;
}) {
  const [, bump] = useState(0);
  const fit = useStore(play.viewportFit, (state) => state.mode);
  const active =
    run.navigationInspector?.state.enabled ||
    run.physicsInspector?.enabled ||
    (run.app
      .tryGet(Debug)
      ?.layers.some((layer) => layer.parts.draw !== undefined && layer.enabled) ??
      false);
  return (
    <Popover
      label={t.play.display}
      align="end"
      style={styles.popup}
      trigger={<IconButton icon="visibility" label={t.play.display} pressed={active} />}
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
  );
}
