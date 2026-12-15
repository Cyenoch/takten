import type { ColorStop, Curve } from "@takten/tween";
import * as stylex from "@stylexjs/stylex";
import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import {
  applyTheme,
  AxisField,
  Badge,
  Button,
  Checkbox,
  CheckboxRow,
  Choice,
  ColorInput,
  ContextMenu,
  createNotices,
  CurveInput,
  Dialog,
  Empty,
  FieldLabel,
  FieldList,
  FieldRow,
  GradientInput,
  IconButton,
  Menu,
  MenuChoice,
  MenuItems,
  MenuSeparator,
  NoticeList,
  NumberField,
  Picker,
  Pair,
  Popover,
  Row,
  RowButton,
  ScrollFade,
  SearchInput,
  Section,
  Select,
  Splitter,
  Separator,
  Slider,
  Tabs,
  TextArea,
  TextInput,
  Toolbar,
  TooltipProvider,
  type Density,
  type Drag,
  type MenuEntry,
  type PickerItem,
  type Scheme,
} from "..";
import { t } from "../../client/messages";
import { Icon, PATHS, type IconName } from "../icon";
import { color, size, space } from "../tokens.stylex";

const styles = stylex.create({
  page: { height: "100%", overflow: "auto", padding: space.xl },
  top: { display: "flex", gap: space.xl, marginBottom: space.xl },
  panel: {
    maxWidth: 1320,
    marginBottom: size.gap,
    padding: space.xl,
    borderRadius: 8,
    backgroundColor: color.panel,
  },
  grid: {
    display: "grid",
    gridTemplateColumns: "96px repeat(6, minmax(0, 1fr))",
    alignItems: "center",
    columnGap: 16,
    rowGap: space.l,
  },
  head: { color: color.muted },
  columns: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    alignItems: "start",
    gap: 16,
    marginTop: 16,
  },
  icons: { display: "flex", flexWrap: "wrap", gap: space.xl },
  tabs: { height: 120, marginBottom: size.gap, maxWidth: 1320 },
  content: { padding: space.xl },
  cell: { display: "flex", alignItems: "center", gap: space.s, minWidth: 0 },
  grow: { flexGrow: 1 },
  narrow: { width: 72 },
  split: { display: "flex", gap: space.xl, height: 60, marginBottom: size.gap },
  side: (width: number) => ({
    display: "grid",
    placeItems: "center",
    width,
    borderRadius: 8,
    backgroundColor: color.panel,
  }),
  handle: { display: "flex" },
  area: { display: "grid", placeItems: "center", height: 60, backgroundColor: color.field },
});

const ignored = () => {};
const noDrag = <T,>(): Drag<T> => ({ update: ignored, commit: ignored, bail: ignored });

const notices = createNotices();
const FRUITS = ["pear", "plum", "fig"].map((value) => ({ value, title: value }));
const MANY: readonly PickerItem[] = Array.from({ length: 500 }, (_, i) => ({
  id: `sprites/${i}.png`,
  title: `sprites/${i}.png`,
  icon: "scene",
  group: i < 3 ? "Recent" : "All",
  disabled: i === 1,
  ...(i === 2 && { hint: "⌘2" }),
}));

const STATES = ["Default", "Hover", "Focus", "Pressed", "Disabled", "Other"] as const;

/** One component, in a cell for each state. `view` gets what the last two need. */
function States({
  name,
  view,
  other,
}: {
  readonly name: string;
  readonly view: (disabled: boolean) => ReactNode;
  /** An error, several values at once, or switched on. */
  readonly other?: ReactNode;
}) {
  return (
    <>
      <span {...stylex.props(styles.head)}>{name}</span>
      <span {...stylex.props(styles.cell)}>{view(false)}</span>
      {["hover", "focus", "hover active"].map((show) => (
        <span key={show} data-show={show} {...stylex.props(styles.cell)}>
          {view(false)}
        </span>
      ))}
      <span {...stylex.props(styles.cell)}>{view(true)}</span>
      <span {...stylex.props(styles.cell)}>{other}</span>
    </>
  );
}

function Controls() {
  const [text, setText] = useState("barrel");
  const [fruit, setFruit] = useState("plum");
  const [checked, setChecked] = useState(true);
  const [amount, setAmount] = useState(40);
  const [number, setNumber] = useState(12.5);
  const [rgba, setRgba] = useState("#3fa7c8cc");
  return (
    <div {...stylex.props(styles.panel)}>
      <div {...stylex.props(styles.grid)}>
        <span />
        {STATES.map((state) => (
          <span key={state} {...stylex.props(styles.head)}>
            {state}
          </span>
        ))}
        <States
          name="Button"
          view={(disabled) => <Button disabled={disabled}>Apply</Button>}
          other={<Button pressed>Random</Button>}
        />
        <States
          name="primary"
          view={(disabled) => (
            <Button look="primary" disabled={disabled}>
              New
            </Button>
          )}
        />
        <States
          name="quiet"
          view={(disabled) => (
            <Button look="quiet" icon="plus" disabled={disabled}>
              Add
            </Button>
          )}
          other={
            <Button look="quiet" pressed>
              100%
            </Button>
          }
        />
        <States
          name="link"
          view={(disabled) => (
            <Button look="link" disabled={disabled}>
              src/game.ts:12
            </Button>
          )}
        />
        <States
          name="IconButton"
          view={(disabled) => <IconButton icon="grid" label="Grid" disabled={disabled} />}
          other={
            <>
              <IconButton icon="grid" label="Grid" pressed />
              <IconButton icon="close" label="Close" small />
              <IconButton icon="play" label="Play" />
              <IconButton icon="stop" label="Stop" tone="running" />
            </>
          }
        />
        <States
          name="TextInput"
          view={(disabled) => (
            <TextInput label="Name" value={text} disabled={disabled} onChange={setText} />
          )}
          other={<TextInput label="Name" value="a b" invalid onChange={ignored} />}
        />
        <States
          name="SearchInput"
          view={(disabled) => (
            <SearchInput
              clearLabel="Clear"
              label="Search"
              placeholder="Search text"
              value=""
              disabled={disabled}
              onChange={ignored}
            />
          )}
          other={
            <SearchInput
              clearLabel="Clear"
              label="Search"
              value="Sprite("
              invalid
              onChange={ignored}
            />
          }
        />
        <States
          name="Select"
          view={(disabled) => (
            <Select
              label="Fruit"
              value={fruit}
              items={FRUITS}
              disabled={disabled}
              onChange={setFruit}
            />
          )}
        />
        <States
          name="Choice"
          view={(disabled) => (
            <Choice
              label="Texture"
              shown="sprites/3.png"
              current="sprites/3.png"
              items={MANY}
              empty="No matches"
              disabled={disabled}
              onPick={ignored}
            />
          )}
          other={
            <Choice
              label="Texture"
              shown="None"
              muted
              items={[]}
              empty="No matches"
              onPick={ignored}
            />
          }
        />
        <States
          name="Checkbox"
          view={(disabled) => (
            <>
              <Checkbox
                label="Visible"
                checked={checked}
                disabled={disabled}
                onChange={setChecked}
              />
              <Checkbox
                label="Hidden"
                checked={!checked}
                disabled={disabled}
                onChange={(on) => setChecked(!on)}
              />
            </>
          )}
          other={<Checkbox label="Multiple values" checked={undefined} onChange={ignored} />}
        />
        <States
          name="Slider"
          view={(disabled) => (
            <Slider
              label="Count"
              value={amount}
              min={0}
              max={100}
              disabled={disabled}
              style={styles.grow}
              onChange={setAmount}
            />
          )}
          other={
            <Slider
              label="Steps"
              value={amount}
              min={0}
              max={100}
              tone="run"
              style={styles.grow}
              onChange={setAmount}
            />
          }
        />
        <States
          name="ColorInput"
          view={(disabled) => (
            <ColorInput
              label="Color"
              alphaLabel="Opacity"
              value={rgba}
              readOnly={disabled}
              onChange={setRgba}
              onDrag={() => ({ update: setRgba, commit: ignored, bail: ignored })}
            />
          )}
          other={
            <ColorInput
              label="Color"
              value={undefined}
              placeholder="—"
              onChange={ignored}
              onDrag={noDrag}
            />
          }
        />
        <States
          name="RowButton"
          view={() => (
            <RowButton icon="scene" onPress={ignored}>
              Ground
            </RowButton>
          )}
          other={
            <RowButton icon="scene" selected onPress={ignored}>
              Ground
            </RowButton>
          }
        />
      </div>
      <NumberRows number={number} onChange={setNumber} />
      <KeyRows />
    </div>
  );
}

/** As they are, with the focus on every key, and read only. */
function KeyRows() {
  const [curve, setCurve] = useState<Curve>([
    { t: 0, v: 0, ease: "backOut" },
    { t: 0.4, v: 1 },
    { t: 1, v: -0.5 },
  ]);
  const [stops, setStops] = useState<readonly ColorStop[]>([
    { t: 0, color: "#fff3cc" },
    { t: 0.5, color: "#ffb54a" },
    { t: 1, color: "#c0392b00" },
  ]);
  const bindings = <T,>(set: (value: T) => void) => ({
    onChange: set,
    onDrag: (): Drag<T> => ({ update: set, commit: ignored, bail: ignored }),
  });
  return (
    <div {...stylex.props(styles.columns)}>
      {["", "focus", "readOnly"].map((show) => (
        <div key={show} data-show={show}>
          <CurveInput
            label="Size"
            words={{
              time: "Time",
              value: "Value",
              ease: "Ease",
              easeOf: t.easing,
              noEase: "No results",
            }}
            value={curve}
            readOnly={show === "readOnly"}
            {...bindings(setCurve)}
          />
          <GradientInput
            label="Color"
            words={{ time: "Time", color: "Color", alpha: "Opacity" }}
            value={stops}
            readOnly={show === "readOnly"}
            {...bindings(setStops)}
          />
        </div>
      ))}
    </div>
  );
}

function NumberRows({
  number,
  onChange,
}: {
  readonly number: number;
  onChange(value: number): void;
}) {
  const [text, setText] = useState("Line 1\nLine 2");
  const range = { min: -100, max: 100, step: 0.5 };
  return (
    <div {...stylex.props(styles.columns)}>
      <FieldList>
        <FieldRow>
          <NumberField
            label="x"
            value={number}
            {...range}
            onChange={onChange}
            onDrag={() => ({ update: onChange, commit: ignored, bail: ignored })}
          />
        </FieldRow>
        <FieldRow
          actions={
            <>
              <IconButton small icon="apply" label="Apply to prefab" />
              <IconButton small icon="reset" label="Reset" />
            </>
          }
        >
          <NumberField
            label="rotation"
            value={Math.PI / 4}
            {...range}
            scale={180 / Math.PI}
            unit="°"
            changed
            onChange={ignored}
            onDrag={noDrag}
          />
        </FieldRow>
        {["", "hover"].map((show) => (
          <div key={show} data-show={show}>
            <FieldRow
              actions={
                <>
                  <IconButton small icon="apply" label="Apply to prefab" />
                  <IconButton small icon="reset" label="Reset" />
                </>
              }
            >
              <FieldLabel changed unit="px">
                Position
              </FieldLabel>
              <Pair>
                {["X", "Y"].map((axis) => (
                  <AxisField
                    key={axis}
                    axis={axis}
                    label={`Position ${axis}`}
                    value={1024}
                    {...range}
                    max={9999}
                    onChange={ignored}
                    onDrag={noDrag}
                  />
                ))}
              </Pair>
            </FieldRow>
          </div>
        ))}
      </FieldList>
      <FieldList>
        <FieldRow>
          <NumberField
            label="Multiple values"
            value={undefined}
            placeholder="—"
            {...range}
            onChange={ignored}
            onDrag={noDrag}
          />
        </FieldRow>
        <FieldRow found>
          <NumberField
            label="Read-only, from problem"
            value={3}
            readOnly
            {...range}
            onChange={ignored}
            onDrag={noDrag}
          />
        </FieldRow>
      </FieldList>
      <FieldList>
        <FieldRow>
          <FieldLabel>text</FieldLabel>
          <TextArea label="text" value={text} onCommit={setText} />
        </FieldRow>
        <CheckboxRow label="world" checked onChange={ignored} />
      </FieldList>
    </div>
  );
}

function Surfaces() {
  const [tab, setTab] = useState("a");
  const [open, setOpen] = useState(true);
  const [dialog, setDialog] = useState(false);
  const [view, setView] = useState("grid");
  const [width, setWidth] = useState(320);
  const [dragged, setDragged] = useState<number | null>(null);
  const items: readonly MenuEntry[] = [
    { id: "copy", title: "Copy", hint: "⌘C", run: ignored },
    { id: "right", title: "Move to right", icon: "dockRight", run: ignored },
    { id: "paste", title: "Paste", hint: "⌘V", disabled: true, run: ignored },
  ];
  return (
    <>
      <Tabs
        label="Panels"
        style={styles.tabs}
        tabs={[
          { id: "a", title: "Problems", icon: "problem", badge: <Badge tone="error">12</Badge> },
          { id: "b", title: "History", icon: "history" },
          { id: "c", title: "Console", badge: <Badge>3</Badge> },
        ]}
        shown={tab}
        end={<IconButton small icon="close" label="Collapse" />}
        menuOf={() => <MenuItems items={items} />}
        onShow={setTab}
      >
        <div {...stylex.props(styles.content)}>
          <Row>Read-only row</Row>
          <Empty>No problems</Empty>
        </div>
      </Tabs>
      <Tabs
        label="Single"
        style={styles.tabs}
        tabs={[{ id: "only", title: "Entities" }]}
        shown="only"
        onShow={ignored}
      >
        <Section
          title="Sprite"
          open={open}
          changed
          actions={<IconButton small icon="close" label="Remove component" />}
          onToggle={setOpen}
        >
          <FieldRow>
            <FieldLabel>texture</FieldLabel>
            <TextInput label="texture" value="barrel.png" onChange={ignored} />
          </FieldRow>
        </Section>
      </Tabs>
      <div {...stylex.props(styles.panel)}>
        <Toolbar label="Tools">
          <IconButton icon="select" label="Select" shortcut="Q" pressed />
          <IconButton icon="move" label="Move" shortcut="W" />
          <Separator />
          <Select
            label="Fruit"
            value="fig"
            items={FRUITS}
            style={styles.narrow}
            onChange={ignored}
          />
          <Popover label="List" ownScroll trigger={<Button>Popover</Button>}>
            {(close) => (
              <Picker
                items={MANY}
                placeholder="Search"
                empty="No matches"
                current="sprites/300.png"
                onPick={close}
              />
            )}
          </Popover>
          <Menu trigger={<Button>Menu</Button>}>
            <MenuItems items={items} />
            <MenuSeparator />
            <MenuChoice
              title="Display"
              value={view}
              items={[
                { value: "grid", title: "Grid" },
                { value: "list", title: "List" },
              ]}
              onChange={setView}
            />
          </Menu>
          <Button onClick={() => setDialog(true)}>Dialog</Button>
          <Button
            onClick={() =>
              notices.add({
                title: "Invalid value",
                description: "Sprite.texture must be an image path",
              })
            }
          >
            Notice
          </Button>
        </Toolbar>
        <ContextMenu trigger={<div {...stylex.props(styles.area)}>ContextMenu</div>}>
          <MenuItems items={items} />
        </ContextMenu>
      </div>
      <div {...stylex.props(styles.split)}>
        <div {...stylex.props(styles.side(dragged ?? width))}>{dragged ?? width}</div>
        {["", "hover", "focus"].map((show) => (
          <div key={show} data-show={show} {...stylex.props(styles.handle)}>
            <Splitter
              side="left"
              label="Width"
              value={width}
              min={120}
              max={600}
              onDrag={setDragged}
              onChange={setWidth}
            />
          </div>
        ))}
      </div>
      <Dialog label="Commands" open={dialog} onClose={() => setDialog(false)}>
        <Picker
          items={MANY}
          placeholder="Search commands"
          empty="No matches"
          onPick={() => setDialog(false)}
        />
      </Dialog>
      <div {...stylex.props(styles.panel, styles.icons)}>
        {(Object.keys(PATHS) as IconName[]).map((name) => (
          <Icon key={name} name={name} />
        ))}
      </div>
    </>
  );
}

/** `#dark,roomy` in the address chooses how it looks. */
function Overview() {
  const [wanted = "", room] = location.hash.slice(1).split(",");
  const [scheme, setScheme] = useState<Scheme>(
    wanted === "light" || wanted === "dark" ? wanted : "system",
  );
  const [density, setDensity] = useState<Density>(room === "roomy" ? "roomy" : "compact");
  applyTheme(scheme, density);
  return (
    <ScrollFade style={styles.page}>
      <div {...stylex.props(styles.top)}>
        <Select
          label="Theme"
          value={scheme}
          items={(["system", "light", "dark"] as const).map((value) => ({ value, title: value }))}
          onChange={setScheme}
        />
        <Select
          label="Density"
          value={density}
          items={(["compact", "roomy"] as const).map((value) => ({ value, title: value }))}
          onChange={setDensity}
        />
      </div>
      <Controls />
      <Surfaces />
      <NoticeList notices={notices} label="Notices" closeLabel="Close" />
    </ScrollFade>
  );
}

createRoot(document.getElementById("editor") as HTMLElement).render(
  <TooltipProvider>
    <Overview />
  </TooltipProvider>,
);
