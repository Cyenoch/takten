import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { GamepadSnapshot, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  Column,
  DragArea,
  Draggable,
  DropTarget,
  FocusScope,
  For,
  Grid,
  Icon,
  Image,
  Index,
  lightTheme,
  onCleanup,
  Row,
  Scroll,
  Show,
  signal,
  Stack,
  Switch,
  Text,
  ThemeProvider,
  typewriter,
  UiApi,
  uiPlugin,
  VirtualList,
  watch,
  type ScrollNode,
  type UiChild,
  type UiNode,
  type UiOptions,
  type UiTextNode,
} from "@takten/ui";
import {
  Badge,
  Button,
  CardFan,
  ItemGrid,
  KeyHint,
  KeyHintBar,
  ListBox,
  Modal,
  Popover,
  Radio,
  RadioGroup,
  RadialMenu,
  RichTooltip,
  SegmentedControl,
  Tabs,
  Tooltip,
  Tree,
  type ItemStack,
} from "./index";

const STEP = 1 / 60;

function setup(
  view: (ctx: {
    readonly app: ReturnType<typeof buildTestApp>;
    readonly platform: ReturnType<typeof headlessForTests>;
  }) => UiChild,
  options: {
    readonly viewport?: Partial<Viewport>;
    readonly ui?: Omit<UiOptions, "platform">;
  } = {},
) {
  const platform = headlessForTests({
    viewport: { width: 800, height: 600, ...options.viewport },
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, ...options.ui })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP + 1e-9);
    }
  };
  ui.mount(() => view({ app, platform }));
  frames();
  const pointer = (
    type: "down" | "move" | "up" | "cancel",
    x: number,
    y: number,
    id = 1,
    pointerType: "mouse" | "touch" | "pen" = "mouse",
    buttons = type === "down" ? 1 : 0,
  ) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType,
      x,
      y,
      buttons,
    });
  const key = (code: string, keyName?: string) => {
    platform.input.emit({
      type: "keydown",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
    platform.input.emit({
      type: "keyup",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
  };
  return { app, platform, ui, frames, pointer, key };
}

function CustomCard(props: { readonly title: string; readonly children?: UiChild }): UiChild {
  return (
    <Box padding="sm" background="surface">
      <Text>{props.title}</Text>
      {props.children}
    </Box>
  );
}

describe("JSX/TSX runtime and component standardization", () => {
  test("compiles and mounts all core, control, and widget JSX elements with typed refs and Fragment", () => {
    let boxRef: UiNode | undefined;
    let scrollRef: ScrollNode | undefined;
    let textRef: UiTextNode | undefined;
    let customRef: UiNode | undefined;
    let pressed = 0;
    const showDetails = signal(true);
    const tab = signal("a");
    const seg = signal<"one" | "two">("one");
    const modalOpen = signal(false);
    const listItems = signal(["alpha", "beta"]);
    const indexedItems = signal(["first", "second"]);

    const { ui, frames } = setup(() => {
      return (
        <Column gap="sm" padding="md">
          <Box
            ref={(n) => {
              boxRef = n;
            }}
            background="surface"
            radius="md"
          >
            <Row gap="xs">
              <Icon name="check" size={16} />
              <Image src={1} width={16} height={16} />
              <Text
                ref={(n) => {
                  textRef = n;
                }}
                color="text"
              >
                Hello {"JSX"}!
              </Text>
            </Row>
          </Box>
          <Grid columns={2} gap="xs">
            <Badge tone="accent" count={12} />
            <Badge tone="danger" count={150} max={99} />
          </Grid>
          <Stack width={120} height={40}>
            <Button variant="primary" onPress={() => pressed++}>
              <Text>Action</Text>
            </Button>
          </Stack>
          <Scroll
            ref={(n) => {
              scrollRef = n;
            }}
            height={80}
            edgeFade={16}
          >
            <Column gap="xs">
              <Text>Line 1</Text>
              <Text>Line 2</Text>
            </Column>
          </Scroll>
          <VirtualList each={listItems} itemHeight={24} height={48}>
            {(item) => <Text>{item}</Text>}
          </VirtualList>
          <Show when={showDetails} fallback={<Text>Hidden</Text>}>
            {(val) => <Text>{() => (val() ? "Shown" : "Off")}</Text>}
          </Show>
          <Switch
            value={tab}
            cases={{
              a: () => <Text>Tab A</Text>,
              b: () => <Text>Tab B</Text>,
            }}
          />
          <For each={listItems}>{(item) => <Text>{item}</Text>}</For>
          <Index each={indexedItems}>
            {(item, idx) => <Text>{() => `${idx}:${item()}`}</Text>}
          </Index>
          <Tabs
            value={tab}
            tabs={[
              { id: "a", label: "A", content: () => <Text>Page A</Text> },
              { id: "b", label: "B", content: <Text>Page B</Text> },
            ]}
          />
          <SegmentedControl
            value={seg}
            options={[
              { value: "one", label: "One" },
              { value: "two", label: "Two" },
            ]}
          />
          <KeyHint action="jump" label="Jump" keys={{ keyboard: "Space", gamepad: "A" }} />
          <KeyHintBar items={[{ action: "jump", label: "Jump", keys: { keyboard: "Space" } }]} />
          <RichTooltip content="Primary" compare="Compare">
            <Text>Hover target</Text>
          </RichTooltip>
          <RadialMenu open={false} items={[{ id: "ping", label: "Ping" }]} onSelect={() => {}} />
          <CardFan cards={["c1", "c2"]}>{(card) => <Text>{card}</Text>}</CardFan>
          <Modal open={modalOpen}>
            <Text>Modal Body</Text>
          </Modal>
          <>
            <CustomCard
              title="Wrapped"
              ref={(n) => {
                customRef = n;
              }}
            >
              <Text>Child</Text>
            </CustomCard>
          </>
        </Column>
      );
    });

    expect(boxRef).toBeDefined();
    expect(boxRef!.children.length).toBe(1);
    expect(scrollRef).toBeDefined();
    expect(typeof scrollRef!.scroll.scrollTo).toBe("function");
    expect(textRef).toBeDefined();
    expect(textRef!.text.value).toBe("Hello JSX!");
    expect(customRef).toBeDefined();
    expect(customRef!.name).toBe("Box");
    expect(ui.root.children.length).toBeGreaterThan(0);

    showDetails.set(false);
    tab.set("b");
    frames();
    expect(pressed).toBe(0);
  });

  test("deferred JSX preserves context providers, lazy Show/Switch ownership, and JSX overlays/lists", () => {
    let radioRoot!: UiNode;
    let dragRoot!: UiNode;
    let themedLeaf!: UiNode;
    let delayedThemeLeaf!: UiNode;
    const delayedOpen = signal(false);

    const open = signal(false);
    const dep = signal(0);
    let effectCalls = 0;
    let cleanups = 0;
    function LazyChild() {
      watch(() => {
        dep();
        effectCalls++;
      });
      onCleanup(() => cleanups++);
      return <Text>Body</Text>;
    }

    const switchMode = signal<"a" | "b">("a");
    let switchCleanups = 0;
    function Branch({ label }: { readonly label: string }) {
      onCleanup(() => switchCleanups++);
      return <Text>{label}</Text>;
    }

    const { ui, frames } = setup(() => (
      <Column>
        <Box
          ref={(n) => {
            radioRoot = n;
          }}
        >
          <RadioGroup value="a">
            <Radio value="a">Option A</Radio>
            <Radio value="b">Option B</Radio>
          </RadioGroup>
        </Box>
        <Box
          ref={(n) => {
            dragRoot = n;
          }}
        >
          <DragArea>
            <DropTarget onDrop={() => {}}>
              <Draggable data="item">Loot</Draggable>
            </DropTarget>
          </DragArea>
        </Box>
        <ThemeProvider theme={lightTheme}>
          <Box
            background="surface"
            ref={(n) => {
              themedLeaf = n;
            }}
          />
          <Show when={delayedOpen}>
            <Box
              background="surface"
              ref={(n) => {
                delayedThemeLeaf = n;
              }}
            />
          </Show>
        </ThemeProvider>
        <Show when={open}>
          <LazyChild />
        </Show>
        <Switch value={switchMode} cases={{ a: <Branch label="A" />, b: <Branch label="B" /> }} />
        <Tooltip content={<Text>Tip</Text>}>
          <Text>Hover</Text>
        </Tooltip>
        <ListBox items={[{ id: "1" }]} by={(x) => x.id} selected={signal(new Set(["1"]))}>
          {(item) => <Text>{() => item().id}</Text>}
        </ListBox>
        <Tree
          roots={[{ id: "r" }]}
          by={(x) => x.id}
          childrenOf={() => []}
          expanded={signal(new Set<string>())}
        >
          {(item) => <Text>{() => item().id}</Text>}
        </Tree>
      </Column>
    ));

    // Context consumers receive parent context even with ordinary JSX children.
    expect(radioRoot.children[0]!.role).toBe("radiogroup");
    expect(dragRoot.children[0]!.children.length).toBeGreaterThan(0);
    expect(themedLeaf.paint.background[0]).toBeGreaterThan(200);

    // Theme inherited through owner chain when deferred Show branch opens after mount.
    delayedOpen.set(true);
    frames();
    expect(delayedThemeLeaf.paint.background).toEqual(themedLeaf.paint.background);

    // Show does not run inactive JSX child prematurely; closing disposes cleanly; reopen runs fresh.
    expect(effectCalls).toBe(0);
    expect(cleanups).toBe(0);
    open.set(true);
    frames();
    expect(effectCalls).toBe(1);
    open.set(false);
    frames();
    expect(cleanups).toBe(1);
    dep.set(1);
    frames();
    expect(effectCalls).toBe(1);
    open.set(true);
    frames();
    expect(effectCalls).toBe(2);

    // Switch disposes previous lazy JSX branch cleanly.
    expect(switchCleanups).toBe(0);
    switchMode.set("b");
    frames();
    expect(switchCleanups).toBe(1);

    // Also verify Popover JSX open/close disposes lazy child cleanly.
    let popCleanups = 0;
    const popOpen = signal(false);
    function PopBody() {
      onCleanup(() => popCleanups++);
      return <Text>Pop</Text>;
    }
    const h2 = setup(() => {
      const anchor = Box({ width: 20, height: 20 });
      return [
        anchor,
        <Popover open={popOpen} onClose={() => {}} anchor={anchor}>
          <PopBody />
        </Popover>,
      ];
    });
    expect(popCleanups).toBe(0);
    popOpen.set(true);
    h2.frames();
    popOpen.set(false);
    h2.frames();
    expect(popCleanups).toBe(1);
    expect(ui.root.children.length).toBeGreaterThan(0);
  });
});

describe("Index<T> and O(1) createSelector ItemGrid", () => {
  test("switching selectedId in a 500-slot ItemGrid triggers <= 2 reactive watchers", () => {
    const slots = signal<readonly (ItemStack<number> | undefined)[]>(
      Array.from({ length: 500 }, (_, i) => ({ item: i, count: 1 })),
    );
    const selectedId = signal<number | undefined>(10);
    let watcherRuns = 0;

    const { frames } = setup(() => (
      <DragArea>
        {() => (
          <ItemGrid slots={slots} columns={25} selected={selectedId} onMove={() => {}}>
            {(stack, selected) => {
              watch(() => {
                selected();
                watcherRuns++;
              });
              return <Text>{() => String(stack().item)}</Text>;
            }}
          </ItemGrid>
        )}
      </DragArea>
    ));

    expect(watcherRuns).toBe(500);
    watcherRuns = 0;

    selectedId.set(340);
    frames();
    expect(watcherRuns).toBeLessThanOrEqual(2);
    expect(watcherRuns).toBe(2);

    watcherRuns = 0;
    selectedId.set(499);
    frames();
    expect(watcherRuns).toBeLessThanOrEqual(2);
    expect(watcherRuns).toBe(2);

    // Setting the exact same selectedId triggers 0 watchers.
    watcherRuns = 0;
    selectedId.set(499);
    frames();
    expect(watcherRuns).toBe(0);
  });

  test("Tabs, SegmentedControl, RadioGroup, and ItemGrid trigger at most 2 reactive style updates", () => {
    const tabVal = signal("id0");
    const segVal = signal("id0");
    const radVal = signal("id0");
    const gridSel = signal<number | undefined>(0);
    const opts = Array.from({ length: 100 }, (_, i) => ({
      value: `id${i}`,
      id: `id${i}`,
      label: `Opt ${i}`,
      content: () => <Box />,
    }));
    const slots = Array.from({ length: 100 }, (_, item) => ({ item, count: 1 }));
    let tabsRoot!: UiNode;
    let segRoot!: UiNode;
    let radRoot!: UiNode;
    let gridRoot!: UiNode;

    const { frames } = setup(() => (
      <Column>
        <Tabs
          ref={(n) => {
            tabsRoot = n;
          }}
          value={tabVal}
          tabs={opts}
        />
        <SegmentedControl
          ref={(n) => {
            segRoot = n;
          }}
          value={segVal}
          options={opts}
        />
        <Box
          ref={(n) => {
            radRoot = n;
          }}
        >
          <RadioGroup value={radVal}>
            {() => opts.map((o) => <Radio value={o.value}>{o.label}</Radio>)}
          </RadioGroup>
        </Box>
        <Box
          ref={(n) => {
            gridRoot = n;
          }}
        >
          <DragArea>
            <ItemGrid slots={slots} columns={10} selected={gridSel} onMove={() => {}}>
              {(stack) => <Text>{() => stack().item}</Text>}
            </ItemGrid>
          </DragArea>
        </Box>
      </Column>
    ));

    const countNodes = (root: UiNode, role: string): UiNode[] => {
      const out: UiNode[] = [];
      const visit = (n: UiNode) => {
        if (n.role === role) out.push(n);
        for (const c of n.children) visit(c);
      };
      visit(root);
      return out;
    };

    const gridSlots = gridRoot.children[0]!.children[0]!.children;
    const instrument = (items: readonly UiNode[]) => {
      let count = 0;
      const walk = (n: UiNode) => {
        const own = n.sources.own as Record<string, unknown>;
        n.sources.own = new Proxy(own, {
          set(target, prop, next) {
            count++;
            return Reflect.set(target, prop, next);
          },
        });
        for (const k of ["background", "borderColor", "borderWidth", "color", "scale", "opacity"]) {
          if (Object.hasOwn(own, k)) {
            let v = own[k];
            Object.defineProperty(own, k, {
              get: () => v,
              set: (next) => {
                count++;
                v = next;
              },
              configurable: true,
              enumerable: true,
            });
          }
        }
        for (const slotKey of ["hover", "press", "style"] as const) {
          let s = n.sources[slotKey];
          Object.defineProperty(n.sources, slotKey, {
            get: () => s,
            set: (next) => {
              count++;
              s = next;
            },
            configurable: true,
          });
        }
        for (const c of n.children) walk(c);
      };
      for (const item of items) walk(item);
      return () => count;
    };

    const tabWrites = instrument(countNodes(tabsRoot, "tab"));
    const segWrites = instrument(countNodes(segRoot, "radio"));
    const radWrites = instrument(countNodes(radRoot, "radio"));
    const gridWrites = instrument(gridSlots);
    tabVal.set("id78");
    segVal.set("id78");
    radVal.set("id78");
    gridSel.set(78);
    frames();
    expect(tabWrites()).toBeLessThanOrEqual(2);
    expect(segWrites()).toBeLessThanOrEqual(2);
    expect(radWrites()).toBeLessThanOrEqual(2);
    expect(gridWrites()).toBeLessThanOrEqual(2);
  });
});

describe("Rich text integration, widgets, and ui.suspendPointer", () => {
  test("KeyHintBar, RadialMenu, CardFan, and RichTooltip work across pointer and gamepad inputs", () => {
    let selectedRadial: string | undefined;
    let radialCanceled = 0;
    let playedCard: string | undefined;
    let selectedCard: string | undefined;
    let fan!: UiNode;
    const padAxes = [0, 0, 0, 0];
    const radialOpen = signal(true);

    const { ui, frames, pointer } = setup(({ platform }) => {
      platform.input.setGamepads([
        {
          index: 0,
          id: "pad",
          axes: padAxes,
          buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
        } as unknown as GamepadSnapshot,
      ]);
      return (
        <Column gap="md" padding="md">
          <KeyHintBar
            items={[
              {
                action: "jump",
                label: "Jump",
                keys: { keyboard: "Space", gamepad: "A", touch: "Tap" },
              },
            ]}
          />
          <RadialMenu
            open={radialOpen}
            radius={100}
            deadzone={20}
            items={[
              { id: "top", label: "Top" },
              { id: "right", label: "Right" },
              { id: "bottom", label: "Bottom" },
              { id: "left", label: "Left" },
            ]}
            onSelect={(item) => {
              selectedRadial = item.id;
            }}
            onCancel={() => {
              radialCanceled++;
            }}
          />
          <CardFan
            ref={(n) => {
              fan = n;
            }}
            cards={["fireball", "shield"]}
            playThreshold={50}
            onPlay={(c) => {
              playedCard = c;
            }}
            onSelect={(c) => {
              selectedCard = c;
            }}
          >
            {(card) => <Text>{card}</Text>}
          </CardFan>
          <RichTooltip open={true} content="Sword" compare="Equipped" placement="left">
            <Box width={40} height={40} />
          </RichTooltip>
        </Column>
      );
    });

    // KeyHintBar responds to ui.inputDevice changes.
    ui.inputDevice.set("touch");
    frames();
    expect(ui.inputDevice.peek()).toBe("touch");

    // RadialMenu highlights right sector via gamepad stick vector.
    padAxes[0] = 0.9;
    padAxes[1] = 0;
    frames();
    // Pointer click inside deadzone cancels.
    const menu = ui.focus.scope!.node;
    const mr = ui.rectOf(menu);
    pointer("down", mr.x + 100, mr.y + 100);
    pointer("up", mr.x + 100, mr.y + 100);
    expect(radialCanceled).toBe(1);

    // Pointer move to top sector (dx=0, dy=-60) and release selects "top".
    pointer("down", mr.x + 100, mr.y + 40);
    pointer("up", mr.x + 100, mr.y + 40);
    expect(selectedRadial).toBe("top");

    // CardFan click selects card without playing, upward drag past playThreshold plays card.
    const firstCard = fan.children[0]!.children[0]!;
    const cr = ui.rectOf(firstCard);
    const cx = cr.x + cr.width / 2;
    const cy = cr.y + cr.height / 2;
    pointer("down", cx, cy);
    pointer("up", cx, cy);
    expect(selectedCard).toBe("fireball");
    expect(playedCard).toBeUndefined();

    // Drag upward by 80px (> playThreshold 50) and release -> plays card.
    pointer("down", cx, cy);
    pointer("move", cx, cy - 20, 1, "mouse", 1);
    pointer("move", cx, cy - 80, 1, "mouse", 1);
    pointer("up", cx, cy - 80);
    expect(playedCard).toBe("fireball");

    // RichTooltip opens dual cards inside overlays.
    const overlayChildren = ui.overlays.parent.children;
    expect(overlayChildren.length).toBeGreaterThan(0);
  });

  test("reentrant ui.suspendPointer, Badge.dot stability, dynamic VirtualList fixes, RadialMenu, CardFan, RichTooltip, KeyHint, Dialogue", async () => {
    // 1. Reentrant suspend in onPointerDown halts bubbling without parent down/cancel.
    let childDown = 0;
    let childCancel = 0;
    let parentDown = 0;
    let parentCancel = 0;
    let downTarget!: UiNode;
    const hDown = setup(({ app }) => {
      const ui = app.get(UiApi);
      return (
        <Box onPointerDown={() => parentDown++} onPointerCancel={() => parentCancel++}>
          <Box
            ref={(n) => {
              downTarget = n;
            }}
            width={60}
            height={40}
            onPointerDown={() => {
              childDown++;
              ui.suspendPointer();
            }}
            onPointerCancel={() => childCancel++}
          />
        </Box>
      );
    });
    const dr = hDown.ui.rectOf(downTarget);
    hDown.pointer("down", dr.x + 5, dr.y + 5);
    expect({ childDown, childCancel, parentDown, parentCancel }).toEqual({
      childDown: 1,
      childCancel: 1,
      parentDown: 0,
      parentCancel: 0,
    });

    // Reentrant suspend + synchronous suspend+resume in onPointerUp suppresses onPress.
    let upPresses = 0;
    let upTarget!: UiNode;
    const hUp = setup(({ app }) => {
      const ui = app.get(UiApi);
      return (
        <Box
          ref={(n) => {
            upTarget = n;
          }}
          width={60}
          height={40}
          onPointerUp={() => {
            ui.suspendPointer()();
          }}
          onPress={() => upPresses++}
        />
      );
    });
    const ur = hUp.ui.rectOf(upTarget);
    hUp.pointer("down", ur.x + 5, ur.y + 5);
    hUp.pointer("up", ur.x + 5, ur.y + 5);
    expect(upPresses).toBe(0);
    expect(hUp.ui.pointerSuspended).toBe(false);

    // 2. VirtualList offscreen same-ID replacement, 0-size rows, scrollToIndex, and half-view edgeFade clamp.
    const dynItems = signal(
      Array.from({ length: 100 }, (_, id) => ({ id, size: id === 0 ? 180 : 40 })),
    );
    let dynList!: ScrollNode;
    let zeroList!: ScrollNode;
    let clampedFade!: ScrollNode;
    const hScroll = setup(() => (
      <Column>
        <VirtualList
          ref={(n) => {
            dynList = n;
          }}
          width={200}
          height={100}
          each={dynItems}
          estimateItemSize={(x) => x.size}
          by={(x) => x.id}
        >
          {(item) => <Box height={() => item().size} />}
        </VirtualList>
        <VirtualList
          ref={(n) => {
            zeroList = n;
          }}
          width={200}
          height={100}
          each={[0, 0, 40, 90]}
          estimateItemSize={30}
          itemGap={5}
        >
          {(item) => <Box height={item} />}
        </VirtualList>
        <Scroll
          ref={(n) => {
            clampedFade = n;
          }}
          width={100}
          height={100}
          scroll="both"
          edgeFade={200}
          scrollbar={false}
        >
          <Box width={500} height={500} />
        </Scroll>
      </Column>
    ));
    dynList.scroll.scrollTo({ y: 2500 }, false);
    hScroll.frames(6);
    const oldMaxY = dynList.scroll.maxY();
    dynItems.set(dynItems.peek().map((x, i) => (i === 0 ? { id: 0, size: 680 } : x)));
    hScroll.frames(6);
    expect(dynList.scroll.maxY()).toBe(oldMaxY + 500);
    dynList.scroll.scrollToIndex(10, { align: "start", animate: false });
    expect(dynList.scroll.y()).toBeGreaterThan(500);

    const zeroRows = zeroList.children[0]!.children[0]!.children[0]!.children;
    expect(zeroRows.map((n) => [n.box.y, n.box.height])).toEqual([
      [0, 0],
      [5, 0],
      [10, 40],
      [55, 90],
    ]);

    expect(clampedFade.children[0]!.clipFade).toEqual({ top: 0, right: 50, bottom: 50, left: 0 });
    clampedFade.scroll.scrollTo({ x: 200, y: 200 }, false);
    hScroll.frames();
    expect(clampedFade.children[0]!.clipFade).toEqual({ top: 50, right: 50, bottom: 50, left: 50 });

    // 3. RadialMenu focusability, keyboard/pad confirm, pad disconnect reset.
    let radSelected = 0;
    const radHighlights: (number | undefined)[] = [];
    const hRad = setup(({ platform }) => {
      platform.input.setGamepads([
        {
          index: 0,
          id: "pad",
          axes: [0.8, 0],
          buttons: Array.from({ length: 16 }, (_, i) => ({
            pressed: i === 0,
            value: i === 0 ? 1 : 0,
          })),
        } as unknown as GamepadSnapshot,
      ]);
      return (
        <RadialMenu
          items={[{ id: "a", label: "A" }]}
          onSelect={() => radSelected++}
          onHighlight={(idx) => radHighlights.push(idx)}
        />
      );
    });
    expect(radHighlights).toContain(0);
    expect(radSelected).toBe(1);
    hRad.platform.input.setGamepads([]);
    hRad.frames();
    expect(radHighlights.at(-1)).toBeUndefined();
    hRad.key("Enter");
    expect(radSelected).toBe(1);
    hRad.key("ArrowUp");
    hRad.key("Enter");
    expect(radSelected).toBe(2);

    // 4. CardFan reordered navigation and start-to-release play threshold.
    const cardsSignal = signal(["A", "B", "C"]);
    let fanNode!: UiNode;
    let fanPlays = 0;
    const hFan = setup(() => (
      <FocusScope>
        <CardFan
          ref={(n) => {
            fanNode = n;
          }}
          cards={cardsSignal}
          playThreshold={70}
          onPlay={() => fanPlays++}
        >
          {(c) => <Text>{c}</Text>}
        </CardFan>
      </FocusScope>
    ));
    const focusables = () => fanNode.children.map((wrap) => wrap.children[0]!);
    const [cardA] = focusables();
    cardsSignal.set(["C", "A", "B"]);
    hFan.frames();
    hFan.ui.focus.set(cardA!);
    hFan.key("ArrowRight");
    expect(hFan.ui.focus.focused!.children[0]!.text?.value).toBe("B");
    const cr = hFan.ui.rectOf(cardA!);
    const cx = cr.x + cr.width / 2;
    const cy = cr.y + cr.height / 2;
    hFan.pointer("down", cx, cy);
    hFan.pointer("move", cx, cy - 20, 1, "mouse", 1);
    hFan.pointer("move", cx, cy - 75, 1, "mouse", 1);
    hFan.pointer("up", cx, cy - 75);
    expect(fanPlays).toBe(1);

    // 5. Badge.dot stays stable without rebuilding sibling views.
    const dotSig = signal(true);
    let badgeBuilds = 0;
    const siblings: UiNode[] = [];
    const hBadge = setup(() => {
      badgeBuilds++;
      return (
        <Column>
          <Badge dot={dotSig} count={120} />
          <Box
            ref={(n) => {
              siblings.push(n);
            }}
          />
        </Column>
      );
    });
    dotSig.set(false);
    hBadge.frames();
    expect(badgeBuilds).toBe(1);
    expect(siblings.length).toBe(1);
    expect(siblings[0]!.disposed).toBe(false);

    // 6. RichTooltip stays inside safe area on narrow 360px viewport and KeyHint renders icon-only global resolveKey.
    let hintNode!: UiNode;
    const hTip = setup(
      () => (
        <Column>
          <Box position="absolute" right={0} top={0}>
            <RichTooltip
              open={true}
              content={"PRIMARY ".repeat(20)}
              compare={"COMPARE ".repeat(20)}
            >
              <Box width={40} height={40} />
            </RichTooltip>
          </Box>
          <KeyHint
            ref={(n) => {
              hintNode = n;
            }}
            action="jump"
          />
        </Column>
      ),
      {
        viewport: {
          width: 360,
          height: 360,
          safeArea: { left: 30, right: 40, top: 24, bottom: 18 },
        },
        ui: { resolveKey: (_, d) => (d === "gamepad" ? { icon: "check" } : "Space") },
      },
    );
    const tipNode = hTip.ui.overlays.parent.children[0]!.children[0]!;
    const tr = hTip.ui.rectOf(tipNode);
    expect(tr.x + tr.width).toBeLessThanOrEqual(320);
    hTip.ui.inputDevice.set("gamepad");
    hTip.frames();
    const keyIcons = hintNode.children[0]!.children;
    expect(keyIcons.some((c) => c.name === "Icon")).toBe(true);

    // 7. Dialogue/typewriter waits for final glyph revealDuration when revealEffect !== "none".
    let twText!: UiTextNode;
    const hTw = setup(() => (
      <Text
        ref={(n) => {
          twText = n;
        }}
        revealEffect="fade"
        revealDuration={0.5}
      >
        A
      </Text>
    ));
    let settled = false;
    const tw = typewriter(twText, { speed: 40 });
    void tw.finished.then((ok) => {
      settled = ok;
    });
    hTw.frames(2);
    await Promise.resolve();
    expect(settled).toBe(false);
    hTw.frames(35);
    await Promise.resolve();
    expect(settled).toBe(true);
  });

  test("Round 3 fixes: onHoverChange suspend guard, RadialMenu pointer ownership/outside cancel, dynamic scrollToIndex alignment, and typewriter setSpeed clock", async () => {
    // 1. onHoverChange(true) calling suspendPointer() or sync suspend+resume aborts down before press/onPress.
    let btn1!: UiNode;
    let pressStarts = 0;
    let presses = 0;
    let cancels = 0;
    const h1 = setup(({ app }) => {
      const ui = app.get(UiApi);
      return (
        <Button
          ref={(n) => {
            btn1 = n;
          }}
          width={80}
          height={40}
          onHoverChange={(h) => {
            if (h) ui.suspendPointer();
          }}
          onPressStart={() => pressStarts++}
          onPress={() => presses++}
          onPointerCancel={() => cancels++}
        >
          <Text>Hold</Text>
        </Button>
      );
    });
    h1.pointer("down", 20, 20);
    expect(btn1.pressed).toBe(false);
    expect(pressStarts).toBe(0);
    expect(cancels).toBe(0);
    expect(h1.ui.pointerSuspended).toBe(true);

    let btn2!: UiNode;
    let syncParentDown = 0;
    let syncPress = 0;
    const h2 = setup(({ app }) => {
      const ui = app.get(UiApi);
      return (
        <Box onPointerDown={() => syncParentDown++}>
          <Button
            ref={(n) => {
              btn2 = n;
            }}
            width={80}
            height={40}
            onHoverChange={(h) => {
              if (h) ui.suspendPointer()();
            }}
            onPress={() => syncPress++}
          >
            <Text>Sync</Text>
          </Button>
        </Box>
      );
    });
    h2.pointer("down", 20, 20);
    h2.pointer("up", 20, 20);
    expect(btn2.pressed).toBe(false);
    expect(syncParentDown).toBe(0);
    expect(syncPress).toBe(0);

    // 2. RadialMenu outside release calls onCancel with 0 selection, and two pointers keep first owner.
    let radialSel = 0;
    let radialCancels = 0;
    const h3 = setup(() => (
      <RadialMenu
        radius={100}
        deadzone={20}
        items={[
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ]}
        onSelect={() => radialSel++}
        onCancel={() => radialCancels++}
      />
    ));
    const dialRect = h3.ui.rectOf(h3.ui.focus.scope!.node);
    const cx = dialRect.x + dialRect.width * 0.5;
    const cy = dialRect.y + dialRect.height * 0.5;
    h3.pointer("down", cx, cy - 50, 1);
    h3.pointer("up", cx, cy - 160, 1);
    expect(radialSel).toBe(0);
    expect(radialCancels).toBe(1);

    h3.pointer("down", cx, cy - 50, 1);
    h3.pointer("down", cx, cy - 60, 2);
    h3.pointer("up", cx, cy - 60, 2);
    expect(radialSel).toBe(0);
    h3.pointer("up", cx, cy - 50, 1);
    expect(radialSel).toBe(1);

    // Reverse release order (owner up first, then stray pointer up) still yields 1 selection.
    h3.pointer("down", cx, cy - 50, 1);
    h3.pointer("down", cx, cy - 60, 2);
    h3.pointer("up", cx, cy - 50, 1);
    expect(radialSel).toBe(2);
    h3.pointer("up", cx, cy - 60, 2);
    expect(radialSel).toBe(2);

    // 3. Dynamic VirtualList.scrollToIndex persists alignment across measurement and cancels on scrollTo.
    let vDyn!: ScrollNode;
    const items = Array.from({ length: 100 }, (_, i) => i);
    const h4 = setup(() => (
      <VirtualList
        ref={(n) => {
          vDyn = n;
        }}
        width={120}
        height={120}
        each={items}
        estimateItemSize={50}
      >
        {(item) => <Box height={() => (item() === 20 ? 100 : 50)} />}
      </VirtualList>
    ));
    vDyn.scroll.scrollToIndex(20, { align: "center", animate: false });
    h4.frames(10);
    const targetRow = vDyn.children[0]!.children[0]!.children[0]!.children.find(
      (n) => n.box.height === 100,
    );
    expect(targetRow).toBeDefined();
    expect(targetRow!.box.y - vDyn.scroll.y()).toBe(10);

    // Competing manual scrollTo cancels pending alignment intent cleanly.
    vDyn.scroll.scrollToIndex(30, { align: "center", animate: false });
    vDyn.scroll.scrollTo({ y: 0 }, false);
    h4.frames(6);
    expect(vDyn.scroll.y()).toBe(0);

    // 4. typewriter final reveal tail uses real unscaled clock when setSpeed(4) is active.
    let twFastNode!: UiTextNode;
    const h5 = setup(() => (
      <Text
        ref={(n) => {
          twFastNode = n;
        }}
        revealEffect="fade"
        revealDuration={0.5}
      >
        A
      </Text>
    ));
    let fastSettled = false;
    const fastTw = typewriter(twFastNode, { speed: 40 });
    fastTw.setSpeed(4);
    void fastTw.finished.then((ok) => {
      fastSettled = ok;
    });
    h5.frames(9); // ~0.15s real time at 60fps: fade (0.5s) is still running
    await Promise.resolve();
    expect(fastSettled).toBe(false);
    h5.frames(30); // >0.5s real time
    await Promise.resolve();
    expect(fastSettled).toBe(true);
  });

  test("wide scaled JSX control inside RichTooltip stays non-overlapping and visible when focused", () => {
    let row!: UiNode;
    const t = setup(() => (
      <FocusScope>
        <Box width={800} height={600}>
          <Box position="absolute" left={60} top={210}>
            <RichTooltip open={true} placement="bottom" content={<Box width={220} height={50} />}>
              <Row
                ref={(n) => {
                  row = n;
                }}
                width={680}
                height={140}
                autoFocus={true}
                focusStyle={{ scale: 1.2 }}
                onPress={() => {}}
              />
            </RichTooltip>
          </Box>
        </Box>
      </FocusScope>
    ));

    t.frames(20);
    const tip = (function findTip(n: UiNode): UiNode | undefined {
      if (n.role === "tooltip") return n;
      for (const c of n.children) {
        const hit = findTip(c);
        if (hit) return hit;
      }
      return undefined;
    })(t.ui.root)!;

    const scaledRow = t.ui.rectOf(row);
    const tipRect = t.ui.rectOf(tip);
    expect(tip.paint.opacity).toBeGreaterThan(0.5);
    expect(scaledRow.height).toBeCloseTo(168, 1);
    const overlapX =
      tipRect.x < scaledRow.x + scaledRow.width && scaledRow.x < tipRect.x + tipRect.width;
    const overlapY =
      tipRect.y < scaledRow.y + scaledRow.height && scaledRow.y < tipRect.y + tipRect.height;
    expect(overlapX && overlapY).toBe(false);
    expect(tipRect.y).toBeGreaterThanOrEqual(scaledRow.y + scaledRow.height + 5.5);
  });
});
