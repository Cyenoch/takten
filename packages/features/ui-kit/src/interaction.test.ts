import { describe, expect, test } from "bun:test";
import { defineBinaryResource, u32 } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { button, defineActions, inputPlugin, readInput } from "@takten/input";
import type { GamepadSnapshot, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Column,
  createInputGuard,
  FocusScope,
  inspect,
  Row,
  Show,
  signal,
  Text,
  UiApi,
  uiKey,
  uiPlugin,
  type UiChild,
  type UiNode,
  type UiPluginOptions,
} from "@takten/ui";
import { Button, Modal, Select, Slider, Tabs, TextInput, Toggle } from "./index";

const actions = defineActions({
  jump: button({ keys: ["Space", uiKey("jump")], gamepadButtons: [0] }),
  right: button({ keys: ["KeyD", "ArrowRight", uiKey("right")], gamepadButtons: [15] }),
  fire: button({ pointerButtons: ["primary"] }),
});
const Player = defineBinaryResource("Player", { jumps: u32(0), shots: u32(0), walked: u32(0) });
const player: Plugin = {
  name: "player",
  requires: ["input"],
  build(b) {
    b.resource(Player).system("update", "player", (app) => {
      const input = readInput(app, actions);
      const state = app.world.resource(Player);
      return () => {
        if (input.justPressed("jump")) state.jumps++;
        if (input.justPressed("fire")) state.shots++;
        if (input.pressed("right")) state.walked++;
      };
    });
  },
};

const STEP = 1 / 60;

function setup(
  view?: () => UiChild,
  viewport: Partial<Viewport> = {},
  options: Omit<UiPluginOptions, "platform"> = {},
) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600, ...viewport } });
  const plugin = uiPlugin({ platform, ...options });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(plugin)
      .use(inputPlugin(actions, plugin.input))
      .use(player),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP + 1e-9);
    }
  };
  if (view) ui.mount(view);
  frames();
  const pointer = (type: "down" | "move" | "up", x: number, y: number, id = 1) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType: "mouse",
      x,
      y,
      buttons: type === "up" ? 0 : 1,
    });
  const click = (node: UiNode) => {
    const r = ui.rectOf(node);
    pointer("down", r.x + r.width / 2, r.y + r.height / 2);
    pointer("up", r.x + r.width / 2, r.y + r.height / 2);
  };
  const key = (code: string, keyName?: string) => {
    platform.input.emit({
      type: "keydown",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
    platform.input.emit({ type: "keyup", code });
  };
  return {
    platform,
    app,
    ui,
    input: plugin.input,
    frames,
    pointer,
    click,
    key,
    player: app.world.resource(Player),
  };
}

const pad = (...pressed: number[]): GamepadSnapshot => ({
  index: 0,
  axes: [0, 0, 0, 0],
  buttons: Array.from({ length: 17 }, (_, i) => ({
    pressed: pressed.includes(i),
    value: Number(pressed.includes(i)),
  })),
});

describe("simulation", () => {
  test("a button with an action reaches the simulation as that input action, once", () => {
    let jump!: UiNode;
    const t = setup(() => (jump = Button({ action: "jump" }, "Jump")));
    t.click(jump);
    t.frames(5);
    expect(t.player.jumps).toBe(1);
    // The press was the interface's, so the game did not shoot.
    expect(t.player.shots).toBe(0);
    t.pointer("down", 700, 500);
    t.pointer("up", 700, 500);
    t.frames(2);
    expect(t.player.shots).toBe(1);
  });

  test("a guarded action does not send a virtual key on re-entry", () => {
    let jump!: UiNode;
    const t = setup(() => {
      const guard = createInputGuard(0.1);
      return (jump = Button({ action: "jump", canPress: guard.isOpen }, "Jump"));
    });
    const r = t.ui.rectOf(jump);
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    t.pointer("down", x, y);
    t.pointer("move", x + r.width + 40, y);
    t.frames(10);
    t.pointer("move", x, y);
    t.frames();
    t.pointer("up", x, y);
    expect(t.player.jumps).toBe(0);
    t.click(jump);
    t.frames();
    expect(t.player.jumps).toBe(1);
  });

  test("using the interface does not change the state hash", () => {
    const count = signal(0);
    const open = signal(false);
    let plus!: UiNode;
    const view = () =>
      Column({ gap: "sm" }, [
        (plus = Button({ onPress: () => count.update((c) => c + 1) }, () => `Count ${count()}`)),
        Modal({ open, onClose: () => open.set(false) }, () => Text("Paused")),
      ]);
    const used = setup(view);
    const untouched = setup();
    for (let i = 0; i < 20; i++) {
      if (i === 3) used.click(plus);
      if (i === 6) open.set(true);
      if (i === 12) used.key("Escape");
      used.frames();
      untouched.frames();
      expect(used.app.world.stateHash()).toBe(untouched.app.world.stateHash());
    }
    expect(count()).toBe(1);
    expect(open()).toBe(false);
  });
});

describe("focus", () => {
  test("a dialog takes keyboard and gamepad from the game and gives them back", () => {
    const open = signal(false);
    let confirmed = 0;
    const confirm = () => {
      confirmed++;
      open.set(false);
    };
    const t = setup(() =>
      Modal({ open, onClose: () => open.set(false) }, () =>
        Button({ autoFocus: true, onPress: confirm }, "OK"),
      ),
    );
    t.platform.input.setGamepads([pad(0)]);
    t.frames(2);
    t.platform.input.setGamepads([pad()]);
    t.frames(2);
    expect(t.player.jumps).toBe(1);
    open.set(true);
    t.frames(2);
    t.key("Space");
    expect(confirmed).toBe(1);
    open.set(true);
    t.frames(30);
    t.platform.input.setGamepads([pad(0)]);
    t.frames(20);
    expect(confirmed).toBe(2);
    expect(open()).toBe(false);
    // Still holding the button that closed the dialog is not a jump.
    expect(t.player.jumps).toBe(1);
    t.platform.input.setGamepads([pad()]);
    t.frames(2);
    t.platform.input.setGamepads([pad(0)]);
    t.frames(2);
    expect(t.player.jumps).toBe(2);
  });
});

test("a direction held while a menu closes moves the player, the button that closed it does nothing", () => {
  const open = signal(true);
  const t = setup(() => [
    Button({ onPress() {} }, "Pause"),
    Modal({ open, onClose: () => open.set(false) }, () =>
      Button({ autoFocus: true, onPress: () => open.set(false) }, "Try again"),
    ),
  ]);
  const { input } = t.platform;
  const closeWith = (press: () => void) => {
    open.set(true);
    t.frames(30);
    press();
    t.frames(5);
    expect(t.player.walked).toBe(0);
    input.emit({ type: "keydown", code: "Space" });
    t.frames(60);
    expect(open()).toBe(false);
    // Holding it on does not move the focus to the button of the HUD.
    expect(t.player.walked).toBeGreaterThan(50);
    expect(t.player.jumps).toBe(0);
  };
  const stands = () => {
    t.frames(2);
    t.player.walked = 0;
    t.frames(5);
    expect(t.player.walked).toBe(0);
  };
  for (const code of ["KeyD", "ArrowRight"]) {
    closeWith(() => input.emit({ type: "keydown", code }));
    input.emit({ type: "keyup", code });
    input.emit({ type: "keyup", code: "Space" });
    stands();
  }
  closeWith(() => input.setGamepads([pad(15)]));
  input.setGamepads([pad()]);
  stands();
});

test("what is held when a menu opens ends, and is no second press when it closes", () => {
  const open = signal(false);
  const t = setup(() => Modal({ open }, () => Button({}, "Buy")));
  for (const code of ["KeyD", "Space"]) t.platform.input.emit({ type: "keydown", code });
  t.frames(5);
  expect(t.player.walked).toBeGreaterThan(0);
  expect(t.player.jumps).toBe(1);
  open.set(true);
  t.frames(2);
  const { walked } = t.player;
  t.frames(10);
  expect(t.player.walked).toBe(walked);
  open.set(false);
  t.frames(10);
  expect(t.player.jumps).toBe(1);
  t.key("Space");
  t.frames(2);
  expect(t.player.jumps).toBe(2);
});

test("the gamepad press with which the game opens a menu does not confirm in it", () => {
  const opened = signal(false);
  let bought = 0;
  const t = setup(() =>
    Modal({ open: opened }, () => Button({ autoFocus: true, onPress: () => bought++ })),
  );
  const { input } = t.platform;
  t.ui.onFrame(() => opened.set(t.player.jumps > 0));
  input.setGamepads([pad(0)]);
  t.frames(30);
  expect([opened(), bought]).toEqual([true, 0]);
  input.setGamepads([pad()]);
  t.frames(2);
  input.setGamepads([pad(0)]);
  t.frames(2);
  expect(bought).toBe(1);
});

test("an action ends when two keys that held its button are let go", () => {
  const t = setup(() =>
    FocusScope({}, () => Button({ action: "right", autoFocus: true }, "Go right")),
  );
  for (const type of ["keydown", "keyup"] as const) {
    for (const code of ["Enter", "Space"]) t.platform.input.emit({ type, code });
    t.frames(3);
  }
  const { walked } = t.player;
  expect(walked).toBeGreaterThan(0);
  t.frames(5);
  expect(t.player.walked).toBe(walked);
});

test("the first focus of a menu is in it, and on something that can be reached", () => {
  const menu = signal("main");
  let bought = 0;
  const buy = () => {
    bought++;
    menu.set("main");
  };
  let openShop!: UiNode;
  const t = setup(() =>
    FocusScope({}, () => [
      Button({ onPress() {} }, "Back"),
      (openShop = Button({ autoFocus: true, onPress: () => menu.set("first") }, "Open")),
      Modal({ open: () => menu() === "first" }, () =>
        Button({ autoFocus: true, onPress: () => menu.set("second") }, "Next"),
      ),
      Modal({ open: () => menu() === "second" }, () => [
        Button({ autoFocus: true, focusable: () => false }, "Sold out"),
        Button({ onPress: buy }, "Buy"),
      ]),
    ]),
  );
  t.frames(2);
  for (let i = 0; i < 3; i++) {
    t.key("Enter");
    t.frames(2);
  }
  expect([menu(), bought]).toEqual(["main", 1]);
  expect(t.ui.focus.focused).toBe(openShop);
});

test("a menu of action buttons works with the keyboard, also in the frame in which it opens", () => {
  const open = signal(false);
  let settings = 0;
  let jump!: UiNode;
  const menu = () => {
    // Made before the scope that they are in.
    const buttons = [
      Button({ onPress: () => settings++ }, "Settings"),
      (jump = Button({ action: "jump", autoFocus: true }, "New game")),
    ];
    return FocusScope({}, () => buttons);
  };
  const t = setup(() => [Button({ action: "jump" }, "In play"), Show(open, menu)]);
  // During play the keyboard stays with the game.
  t.ui.focus.step(1);
  expect(t.ui.focus.active).toBe(false);
  open.set(true);
  t.key("Enter");
  t.frames(2);
  expect([settings, t.player.jumps]).toEqual([0, 1]);
  t.key("ArrowUp");
  t.key("Enter");
  t.key("ArrowDown");
  expect(t.ui.focus.focused).toBe(jump);
  t.key("Enter");
  t.frames(2);
  expect([settings, t.player.jumps]).toEqual([1, 2]);
});

describe("widgets", () => {
  test("toggle, slider and select write the signal they are given", () => {
    const on = signal(false);
    const volume = signal(0.5);
    const mode = signal("easy");
    let toggle!: UiNode;
    let slider!: UiNode;
    let select!: UiNode;
    const options = [
      { value: "easy", label: "Easy" },
      { value: "hard", label: "Hard" },
    ];
    const t = setup(() =>
      Column({ gap: "md", align: "start", padding: "lg" }, [
        (toggle = Toggle({ value: on })),
        (slider = Slider({ value: volume, width: 200 })),
        (select = Select({ value: mode, options })),
      ]),
    );
    t.click(toggle);
    expect(on()).toBe(true);
    const r = t.ui.rectOf(slider);
    t.pointer("down", r.x + r.width - 1, r.y + r.height / 2);
    t.pointer("move", r.x + r.width + 500, r.y);
    t.pointer("up", r.x + r.width + 500, r.y);
    expect(volume()).toBe(1);
    t.click(select);
    t.frames(30);
    const option = t.ui.overlays.parent.children[0];
    expect(option).toBeDefined();
    const list = t.ui.rectOf(option as UiNode);
    const trigger = t.ui.rectOf(select);
    expect(list.y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
    t.pointer("down", list.x + 40, list.y + list.height - 15);
    t.pointer("up", list.x + 40, list.y + list.height - 15);
    t.frames(30);
    expect(mode()).toBe("hard");
    expect(t.ui.overlays.parent.painted).toEqual([]);
  });

  test("the press that closes a list does nothing else, neither to a button below it nor to the game", () => {
    let presses = 0;
    let list!: UiNode;
    let other!: UiNode;
    const t = setup(() =>
      Row({ gap: "lg", align: "start" }, [
        (list = Select({ value: "a", options: [{ value: "a", label: "A" }] })),
        (other = Button({ onPress: () => presses++ })),
      ]),
    );
    const isOpen = () => t.ui.overlays.parent.children.length > 0;
    t.click(list);
    t.frames(30);
    expect(isOpen()).toBe(true);
    t.click(other);
    t.frames(30);
    expect(isOpen()).toBe(false);
    expect(presses).toBe(0);
    t.click(list);
    t.frames(30);
    t.pointer("down", 700, 500);
    t.pointer("move", 710, 500);
    t.frames();
    t.pointer("up", 710, 500);
    t.frames();
    expect(t.player.shots).toBe(0);
    t.click(other);
    expect(presses).toBe(1);
  });

  test("a text field edits through the platform keyboard and closes it when it disappears", () => {
    const name = signal("Egg");
    const shown = signal(true);
    const submitted: string[] = [];
    let field!: UiNode;
    const input = () =>
      (field = TextInput({
        alignSelf: "start",
        value: name,
        maxLength: 12,
        onSubmit: (v) => submitted.push(v),
      }));
    const t = setup(() => Show(shown, input));
    const { textInput } = t.platform;
    t.click(field);
    expect(textInput.current).toMatchObject({ value: "Egg", maxLength: 12 });
    textInput.emit({ type: "value", value: "Egg 2" });
    // Typing is not playing.
    t.key("Space");
    t.frames(3);
    expect(t.player.jumps).toBe(0);
    textInput.emit({ type: "confirm", value: "Egg 2" });
    expect(name()).toBe("Egg 2");
    expect(submitted).toEqual(["Egg 2"]);
    expect(textInput.current).toBeUndefined();
    const { width } = t.ui.rectOf(field);
    name.set("A much longer name ".repeat(20));
    t.frames();
    expect(t.ui.rectOf(field).width).toBe(width);
    t.click(field);
    expect(textInput.current).toBeDefined();
    shown.set(false);
    t.frames();
    expect(textInput.current).toBeUndefined();
  });

  test("a field with the focus takes what is typed, however the focus got there", () => {
    const name = signal("");
    let field!: UiNode;
    const t = setup(() =>
      FocusScope({}, () =>
        Column({ gap: "md" }, [
          Button({ autoFocus: true }, "Back"),
          (field = TextInput({ value: name })),
        ]),
      ),
    );
    const { input, textInput } = t.platform;
    const down = "ArrowDown";
    const press = (code: string, key: string) => {
      input.emit({ type: "keydown", code, key });
      input.emit({ type: "keyup", code });
    };
    const ways: Record<string, () => void> = {
      keyboard: () => t.key(down),
      gamepad: () => {
        input.setGamepads([pad(13)]);
        t.frames();
        input.setGamepads([pad()]);
      },
    };
    for (const [way, go] of Object.entries(ways)) {
      go();
      t.frames(2);
      // Only passing by opens no keyboard on a phone, and neither does a key that writes nothing.
      press("ShiftLeft", "Shift");
      press("F5", "F5");
      expect(textInput.current).toBeUndefined();
      press("KeyE", "e");
      expect(textInput.current).toBeDefined();
      textInput.emit({ type: "value", value: way });
      expect(name()).toBe(way);
      textInput.emit({ type: "close", value: way });
      t.frames(2);
      t.key("ArrowUp");
      t.frames(2);
    }
    t.click(field);
    expect(textInput.current).toBeDefined();
    textInput.emit({ type: "value", value: "pointer" });
    expect(name()).toBe("pointer");
  });
});

test("the name of a control follows the language", () => {
  const language = signal("en");
  let close!: UiNode;
  let choice!: UiNode;
  const words: Record<string, readonly [string, string]> = {
    en: ["Close", "Easy"],
    de: ["Schließen", "Leicht"],
  };
  const word = (i: 0 | 1) => () => words[language()]?.[i] ?? "";
  setup(() =>
    Column({}, [
      (close = Button({ label: word(0), onPress() {} })),
      (choice = Select({ value: 1, options: [{ value: 1, label: word(1) }] })),
    ]),
  );
  const mounted = [close, choice] as const;
  const names = () => [inspect(mounted[0]).label, inspect(mounted[1]).value];
  expect(names()).toEqual(["Close", "Easy"]);
  language.set("de");
  expect(names()).toEqual(["Schließen", "Leicht"]);
});

describe("custom navigation keybindings", () => {
  test("supports full WASD + KeyE + Backspace override and ignores replaced defaults", () => {
    const focused: string[] = [];
    const pressed: string[] = [];
    const open = signal(true);
    const cell = (id: string, autoFocus = false) =>
      Button({
        width: 80,
        height: 40,
        focusId: id,
        autoFocus,
        onFocusChange: (on) => on && focused.push(id),
        onPress: () => pressed.push(id),
      });
    const t = setup(
      () =>
        Modal({ open, onClose: () => open.set(false) }, () =>
          Column({ gap: "md", padding: "md" }, [
            Row({ gap: "md" }, [cell("a", true), cell("b")]),
            Row({ gap: "md" }, [cell("c"), cell("d")]),
          ]),
        ),
      {},
      {
        navigation: {
          directions: { KeyW: "up", KeyS: "down", KeyA: "left", KeyD: "right" },
          confirm: ["KeyE"],
          back: ["Backspace"],
        },
      },
    );
    t.frames();
    t.key("KeyD");
    t.key("KeyS");
    t.key("KeyA");
    t.key("KeyW");
    expect(focused).toEqual(["a", "b", "d", "c", "a"]);

    t.key("KeyE");
    expect(pressed).toEqual(["a"]);

    // Default Escape is replaced when `back` is overridden; Backspace closes the modal.
    t.key("Escape");
    expect(open()).toBe(true);
    t.key("Backspace");
    expect(open()).toBe(false);
  });

  test("preserves typing on focused TextInput for WASD, KeyE, and Backspace", () => {
    const text = signal("hi");
    const open = signal(true);
    let field!: UiNode;
    const t = setup(
      () =>
        Modal({ open, onClose: () => open.set(false) }, () =>
          Column({ gap: "md", padding: "md" }, [
            Button({ autoFocus: true, focusId: "btn" }, "Top"),
            (field = TextInput({ value: text, focusId: "input" })),
          ]),
        ),
      {},
      {
        navigation: {
          directions: { KeyW: "up", KeyS: "down", KeyA: "left", KeyD: "right" },
          confirm: ["KeyE"],
          back: ["Backspace"],
        },
      },
    );
    t.frames();
    // Navigate onto TextInput with KeyS, then type WASD / E / Backspace into it.
    t.key("KeyS");
    expect(t.ui.focus.focused).toBe(field);

    t.key("KeyW", "w");
    expect(open()).toBe(true);
    expect(t.ui.focus.focused).toBe(field);
    expect(t.platform.textInput.current).toBeDefined();

    // Once active, keysHeld prevents navigation, confirm, and back while editing.
    t.key("KeyS", "s");
    t.key("KeyA", "a");
    t.key("KeyD", "d");
    t.key("KeyE", "e");
    t.key("Backspace", "Backspace");
    expect(open()).toBe(true);
    expect(t.ui.focus.focused).toBe(field);
    t.platform.textInput.emit({ type: "value", value: "wasde" });
    expect(text()).toBe("wasde");

    // Closing the text session and focusing the field again also lets KeyE and Backspace type rather than confirm/close.
    t.platform.textInput.emit({ type: "close", value: "wasde" });
    t.frames();
    expect(t.ui.keysHeld).toBe(false);
    t.key("KeyE", "e");
    expect(open()).toBe(true);
    expect(t.platform.textInput.current).toBeDefined();
    t.platform.textInput.emit({ type: "close", value: "wasde" });
    t.frames();
    t.key("Backspace", "Backspace");
    expect(open()).toBe(true);
    expect(t.platform.textInput.current).toBeDefined();
  });

  test("partial navigation overrides preserve omitted defaults", () => {
    const focused: string[] = [];
    const pressed: string[] = [];
    const open = signal(true);
    const cell = (id: string, autoFocus = false) =>
      Button({
        width: 80,
        height: 40,
        focusId: id,
        autoFocus,
        onFocusChange: (on) => on && focused.push(id),
        onPress: () => pressed.push(id),
      });
    const t = setup(
      () =>
        Modal({ open, onClose: () => open.set(false) }, () =>
          Row({ gap: "md", padding: "md" }, [cell("a", true), cell("b")]),
        ),
      {},
      { navigation: { confirm: ["KeyE"] } },
    );
    t.frames();
    // Omitted `directions` still uses arrows, and omitted `back` still uses Escape.
    t.key("ArrowRight");
    expect(focused).toEqual(["a", "b"]);
    t.key("KeyE");
    expect(pressed).toEqual(["b"]);
    t.key("Escape");
    expect(open()).toBe(false);
  });

  test("suppresses held direction repeat when text editing takes keyboard ownership", () => {
    const open = signal(true);
    let field!: UiNode;
    let bottom!: UiNode;
    const t = setup(
      () =>
        Modal({ open, onClose: () => open.set(false) }, () =>
          Column({ gap: "md", padding: "md" }, [
            Button({ autoFocus: true, focusId: "top" }, "Top"),
            (field = TextInput({ value: "", focusId: "input" })),
            (bottom = Button({ focusId: "bottom" }, "Bottom")),
          ]),
        ),
      {},
      {
        navigation: {
          directions: { KeyW: "up", KeyS: "down", KeyA: "left", KeyD: "right" },
          confirm: ["KeyE"],
          back: ["Backspace"],
        },
      },
    );
    t.frames();
    // Hold KeyS to focus the TextInput without releasing it, then type "w" to open editing.
    t.platform.input.emit({ type: "keydown", code: "KeyS", key: "s" });
    expect(t.ui.focus.focused).toBe(field);
    t.key("KeyW", "w");
    expect(t.ui.keysHeld).toBe(true);
    // Advance past repeat delay + several intervals while KeyS remains held.
    t.frames(40);
    expect(t.ui.keysHeld).toBe(true);
    expect(t.ui.focus.focused).toBe(field);
    expect(bottom.focused).toBe(false);
    t.platform.input.emit({ type: "keyup", code: "KeyS" });
  });

  test("treats Ctrl+Backspace on focused TextInput as editing rather than back", () => {
    const open = signal(true);
    let field!: UiNode;
    const t = setup(
      () =>
        Modal({ open, onClose: () => open.set(false) }, () =>
          Column({ gap: "md", padding: "md" }, [
            Button({ autoFocus: true, focusId: "top" }, "Top"),
            (field = TextInput({ value: "hello world", focusId: "input" })),
          ]),
        ),
      {},
      {
        navigation: {
          directions: { KeyW: "up", KeyS: "down" },
          confirm: ["KeyE"],
          back: ["Backspace"],
        },
      },
    );
    t.frames();
    t.key("KeyS");
    expect(t.ui.focus.focused).toBe(field);

    t.platform.input.emit({ type: "keydown", code: "ControlLeft", key: "Control" });
    t.key("Backspace", "Backspace");
    t.platform.input.emit({ type: "keyup", code: "ControlLeft" });
    expect(open()).toBe(true);
    expect(t.platform.textInput.current).toBeDefined();
  });

  test("distinguishes typing Space (onType) from activating Enter (onPress) on focused TextInput", () => {
    const events: string[] = [];
    let field!: UiNode;
    const t = setup(() =>
      FocusScope({}, () => [
        (field = TextInput({
          autoFocus: true,
          value: "",
          onPress: () => events.push("press"),
          onType: () => events.push("type"),
        })),
      ]),
    );
    t.frames();
    expect(t.ui.focus.focused).toBe(field);

    t.key("Space", " ");
    expect(events).toEqual(["type"]);
    expect(t.platform.textInput.current).toBeDefined();
    t.platform.textInput.emit({ type: "close", value: " " });
    t.frames();

    t.key("Enter", "Enter");
    expect(events).toEqual(["type", "press"]);
  });

  test("Tabs supports paging keys, wrap vs clamp behavior, shoulder opt-out, and entering focus-visible mode", () => {
    const active = signal("0");
    let tabBtn0!: UiNode;
    const t = setup(() =>
      FocusScope({}, () =>
        Tabs({
          tabs: [
            { id: "0", label: "One", content: Text("Body 1") },
            { id: "1", label: "Two", content: Text("Body 2") },
            { id: "2", label: "Three", content: Text("Body 3") },
          ],
          value: () => active(),
          onChange: (id) => active.set(id),
          renderTab: (tab, s) => {
            const label = Text(() => `${tab.label as string}${s.selected() ? "!" : ""}`);
            if (s.index === 0) tabBtn0 = label;
            return label;
          },
          paging: {
            previousKeys: ["BracketLeft"],
            nextKeys: ["BracketRight"],
            wrap: false,
          },
        }),
      ),
    );

    // Pointer click hides focus-visible ring.
    const r = t.ui.rectOf(tabBtn0);
    t.platform.input.emit({
      type: "pointerdown",
      id: 1,
      pointerType: "mouse",
      x: r.x + 2,
      y: r.y + 2,
      buttons: 1,
    });
    t.platform.input.emit({
      type: "pointerup",
      id: 1,
      pointerType: "mouse",
      x: r.x + 2,
      y: r.y + 2,
      buttons: 0,
    });
    t.frames();
    expect(t.ui.focus.visible).toBe(false);

    // Paging previous at 0 with wrap: false clamps cleanly and still restores focus-visible mode.
    t.key("BracketLeft");
    expect(active()).toBe("0");
    expect(t.ui.focus.visible).toBe(true);

    // Step forward through tabs; clamp at last item.
    t.key("BracketRight");
    expect(active()).toBe("1");
    t.key("BracketRight");
    expect(active()).toBe("2");
    t.key("BracketRight");
    expect(active()).toBe("2");

    // Separate Tabs with wrap: true and shoulder: false ignores shoulder buttons and wraps on keys.
    const wrapped = signal("a");
    let tabChanges = 0;
    const tWrap = setup(() =>
      FocusScope({}, () =>
        Tabs({
          tabs: [
            { id: "a", label: "A", content: () => Text("A") },
            { id: "b", label: "B", content: () => Text("B") },
          ],
          value: () => wrapped(),
          onChange: (id) => {
            tabChanges++;
            wrapped.set(id);
          },
          paging: {
            previousKeys: ["KeyQ"],
            nextKeys: ["KeyE"],
            shoulder: false,
            wrap: true,
          },
        }),
      ),
    );
    tWrap.key("KeyQ");
    expect(wrapped()).toBe("b");
    tWrap.key("KeyE");
    expect(wrapped()).toBe("a");
    tWrap.platform.input.setGamepads([
      {
        index: 0,
        id: "Pad",
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 16 }, (_, idx) => ({
          pressed: idx === 5,
          value: idx === 5 ? 1 : 0,
        })),
      },
    ]);
    tWrap.frames();
    expect(tabChanges).toBe(2);

    // Tabs outside any FocusScope preserves paging and restores focus-visible mode after pointer click.
    const unscopedActive = signal("t0");
    let unscopedTab0!: UiNode;
    const tUnscoped = setup(() =>
      Tabs({
        tabs: [
          { id: "t0", label: "First", content: () => Text("First") },
          { id: "t1", label: "Second", content: () => Text("Second") },
        ],
        value: () => unscopedActive(),
        onChange: (id) => unscopedActive.set(id),
        renderTab: (tab, s) => {
          const el = Text(tab.label as string);
          if (s.index === 0) unscopedTab0 = el;
          return el;
        },
        paging: {
          previousKeys: ["BracketLeft"],
          nextKeys: ["BracketRight"],
        },
      }),
    );
    const ur = tUnscoped.ui.rectOf(unscopedTab0);
    tUnscoped.platform.input.emit({
      type: "pointerdown",
      id: 1,
      pointerType: "mouse",
      x: ur.x + 2,
      y: ur.y + 2,
      buttons: 1,
    });
    tUnscoped.platform.input.emit({
      type: "pointerup",
      id: 1,
      pointerType: "mouse",
      x: ur.x + 2,
      y: ur.y + 2,
      buttons: 0,
    });
    tUnscoped.frames();
    expect(tUnscoped.ui.focus.visible).toBe(false);
    expect(tUnscoped.ui.focus.focused).toBeUndefined();

    tUnscoped.key("BracketRight");
    expect(unscopedActive()).toBe("t1");
    expect(tUnscoped.ui.focus.visible).toBe(true);
  });
});
