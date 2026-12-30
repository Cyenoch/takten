import * as stylex from "@stylexjs/stylex";
import { useRef, type RefObject } from "react";

import { Button, Checkbox, Dialog, ScrollFade, Select, shared } from "../../ui";
import { color, font, space } from "../../ui/tokens.stylex";
import { shortName } from "../changes";
import { useSession } from "../hooks";
import { t } from "../messages";
import { useStore } from "../store";
import { prefabClashes, type KeepGroup } from "./keep";
import type { PlayService } from "./plugin";
import type { PlayRun } from "./run";
import { canGoBack, type Offer, type WriteBack } from "./offer";

const styles = stylex.create({
  list: {
    display: "grid",
    gap: space.l,
    maxHeight: "50vh",
    paddingInline: space.xl,
    paddingBlockStart: space.xl,
    overflow: "auto",
  },
  group: {
    display: "grid",
    gridTemplateColumns: "16px minmax(0, 1fr) auto 12px auto",
    alignItems: "center",
    columnGap: space.l,
  },
  title: {
    gridColumn: "1 / -1",
    display: "flex",
    alignItems: "center",
    gap: space.l,
    minHeight: 28,
  },
  name: { fontWeight: font.strong },
  into: { width: 168 },
  row: {
    gridColumn: "1 / -1",
    display: "grid",
    gridTemplateColumns: "subgrid",
    alignItems: "center",
    minHeight: 24,
  },
  off: { color: color.muted },
  value: { textAlign: "end" },
  clash: { color: color.error },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: space.l,
    padding: space.xl,
  },
  back: { marginInlineEnd: "auto" },
  hint: { paddingInline: space.xl, paddingTop: space.l, color: color.muted },
});

function Group({
  group,
  clashes,
  writing,
}: {
  readonly group: KeepGroup;
  readonly clashes: ReadonlyMap<string, readonly string[]>;
  readonly writing: WriteBack;
}) {
  const { key, title, lost, prefab, intoPrefab, rows } = group;
  const { ticks, prefabs } = writing.state;
  return (
    <section aria-label={title} {...stylex.props(styles.group)}>
      <div {...stylex.props(styles.title)}>
        <h3 title={title} {...stylex.props(styles.name, shared.grow, shared.ellipsis)}>
          {title}
        </h3>
        {lost !== null && <span {...stylex.props(shared.muted)}>{lost}</span>}
        {prefab !== null && rows.some((row) => row.lost === null) && (
          <Select
            label={`${title}: ${t.play.into.label}`}
            style={styles.into}
            value={intoPrefab ? "prefab" : "scene"}
            items={[
              { value: "scene", title: t.play.into.scene },
              { value: "prefab", title: t.play.into.prefab(prefab) },
            ]}
            onChange={(next) =>
              writing.set({ prefabs: { ...prefabs, [key]: next === "prefab" ? prefab : "" } })
            }
          />
        )}
      </div>
      {rows.map((row) => {
        const on = writing.isTicked(group, row);
        const others = clashes.get(row.key);
        return (
          <label key={row.key} {...stylex.props(styles.row, !on && styles.off)}>
            <Checkbox
              label={`${title}: ${row.label}`}
              checked={on}
              disabled={(lost ?? row.lost) !== null}
              onChange={(next) => writing.set({ ticks: { ...ticks, [row.key]: next } })}
            />
            <span {...stylex.props(shared.ellipsis)}>
              {row.label}
              {row.lost !== null && <span {...stylex.props(shared.muted)}> ({row.lost})</span>}
              {row.rewound && <span {...stylex.props(shared.muted)}> ({t.play.rewound})</span>}
              {others && (
                <span {...stylex.props(styles.clash)}> {t.play.clash(others.join(", "))}</span>
              )}
            </span>
            <span {...stylex.props(shared.muted, shared.number, styles.value)}>{row.before}</span>
            <span aria-hidden>{row.before !== null && "→"}</span>
            <span {...stylex.props(shared.number, styles.value)}>{row.after}</span>
          </label>
        );
      })}
    </section>
  );
}

function Offered({
  writing,
  offer,
  primary,
  exportRun,
}: {
  readonly exportRun: (() => void) | null;
  readonly writing: WriteBack;
  readonly offer: Offer;
  readonly primary: RefObject<HTMLButtonElement | null>;
}) {
  // The comparison is always with what the documents have now.
  useSession((state) => state.documents);
  const isWriting = useStore(writing, (state) => state.writing);
  const groups = writing.groups(offer.changes);
  const chosen = writing.chosen(groups);
  const count = chosen.flatMap(({ rows }) => rows).length;
  const clashes = prefabClashes(chosen);
  const isOwn = offer.changes === null;
  const { leaving } = offer;
  const next = leaving?.to ?? "inspect";
  const hasStepEdits =
    isOwn &&
    groups.some((group) =>
      group.rows.some((row) => row.edits.some((edit) => edit.scope?.kind === "step-override")),
    );
  const promotable = groups.some(
    (group) => group.lost === null && group.rows.some((row) => row.lost === null),
  );
  return (
    <>
      <ScrollFade style={styles.list}>
        {groups.map((group) => (
          <Group key={group.key} group={group} clashes={clashes} writing={writing} />
        ))}
      </ScrollFade>
      {hasStepEdits && <div {...stylex.props(styles.hint)}>{t.play.stepOnly}</div>}
      <div {...stylex.props(styles.actions)}>
        {canGoBack(offer) && (
          <Button
            ref={promotable ? undefined : primary}
            style={styles.back}
            disabled={isWriting}
            onClick={() => writing.back()}
          >
            {leaving ? t.play.back[leaving.back] : t.play.cancel}
          </Button>
        )}
        {hasStepEdits && exportRun && (
          <Button disabled={isWriting} onClick={exportRun} title={t.play.exportRepro}>
            {t.play.export}
          </Button>
        )}
        {isOwn && (
          <Button look="danger" disabled={isWriting} onClick={() => writing.finish()}>
            {next === "inspect" && groups.length === 0
              ? t.play.returnOriginal
              : t.play.discard[next]}
          </Button>
        )}
        {promotable && (
          <Button
            look="primary"
            ref={primary}
            disabled={count === 0 || clashes.size > 0 || isWriting}
            onClick={() => void writing.write()}
          >
            {isOwn ? t.play.keep[next](count) : t.play.write(count)}
          </Button>
        )}
      </div>
    </>
  );
}

export function WriteBackDialog({
  writing,
  play,
  onExport,
}: {
  readonly writing: WriteBack;
  readonly play: PlayService;
  onExport(run: PlayRun): void;
}) {
  const run = useStore(play.state, (state) => state.run);
  const { offer } = useStore(writing, (state) => state);
  const primary = useRef<HTMLButtonElement>(null);
  const files = writing.groups(offer?.changes ?? null).flatMap(({ rows }) =>
    rows.flatMap(({ edits, command }) => {
      if (edits.length > 0) return edits.map(({ file }) => shortName(file));
      const file = (command?.input as { readonly file?: string } | undefined)?.file;
      return file ? [shortName(file)] : [];
    }),
  );
  const names = [...new Set(files)].join(", ");
  return (
    <Dialog
      label={
        offer?.changes
          ? t.play.writeBackTo(names)
          : names
            ? t.play.keepIn(names)
            : t.play.matchesProject
      }
      titled
      open={offer !== null}
      focus={primary}
      onClose={() => writing.back()}
    >
      {offer && (
        <Offered
          writing={writing}
          offer={offer}
          primary={primary}
          exportRun={run && !run.trial ? () => onExport(run) : null}
        />
      )}
    </Dialog>
  );
}
