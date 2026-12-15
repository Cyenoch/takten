import type { LiveInput, VirtualButtonDef, VirtualControl } from "@takten/input";

import {
  batch,
  onCleanup,
  signal,
  type Reactive,
  type ReadSignal,
  Box,
  Column,
  Row,
  type BoxProps,
  Show,
  useTouchSize,
  useUi,
  type Content,
  type UiChild,
  Icon,
  type UiNode,
  type UiPointerEvent,
  type Style,
  FocusScope,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";
import { Button } from "./button";
import { StickFace, trackStick, type StickState } from "./joystick";
import { Slider } from "./slider";

/** An on-screen button as it is now. UI units; (x, y) is the centre, `radius` that of the corners. */
export interface TouchButtonState {
  readonly action: string;
  readonly pressed: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly opacity: number;
}

/** What on-screen controls look like. Their place, size and opacity are up to the definitions and the player. */
export interface TouchLooks {
  /** What is on the default button of an action, such as an icon. */
  readonly content?: Readonly<Partial<Record<string, Content>>>;
  /** Fills the box of a button, in place of the default disc. */
  readonly button?: (state: ReadSignal<TouchButtonState>) => UiChild;
  /** Fills the box of a stick, in place of the default ring and knob. */
  readonly stick?: (state: ReadSignal<StickState>) => UiChild;
}

export interface TouchControlsProps extends TouchLooks {
  /** `app.get(LiveInput)`. */
  readonly input: LiveInput;
  readonly player?: number;
}

const FACE: Style = {
  grow: 1,
  justify: "center",
  align: "center",
  background: "#00000040",
  borderWidth: 2,
  borderColor: "#ffffff80",
  color: "#ffffff",
};

function ButtonFace(state: ReadSignal<TouchButtonState>, content?: Content): UiNode {
  return Box(
    {
      radius: () => state().radius,
      // Down at once, up softly.
      style: () => ({
        ...FACE,
        transition: "fast",
        ...(state().pressed && {
          background: "#ffffffb0",
          color: "#000000",
          scale: 0.92,
          transition: "none",
        }),
      }),
    },
    content?.(),
  );
}

function trackButton(
  props: TouchControlsProps,
  action: string,
  def: VirtualButtonDef,
): ReadSignal<TouchButtonState> {
  const { input, player } = props;
  const ui = useUi();
  const current = (): TouchButtonState => {
    const { x, y, width, height, radius, opacity, pressed } = input.virtualButton(def, player);
    const { scale: k } = ui.viewport.peek();
    return {
      action,
      pressed,
      x: x / k,
      y: y / k,
      width: width / k,
      height: height / k,
      radius: radius / k,
      opacity,
    };
  };
  const state = signal(current());
  onCleanup(
    ui.onFrame(() => {
      const next = current();
      const last = state.peek();
      const keys = Object.keys(next) as (keyof TouchButtonState)[];
      if (keys.some((key) => next[key] !== last[key])) state.set(next);
    }),
  );
  return state;
}

interface Place {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly opacity: number;
}

const placed = (at: () => Place): BoxProps => ({
  position: "absolute",
  left: 0,
  top: 0,
  width: () => at().width,
  height: () => at().height,
  x: () => at().x - at().width / 2,
  y: () => at().y - at().height / 2,
});

const stickPlace = ({ base, radius, opacity }: StickState): Place => ({
  ...base,
  width: 2 * radius,
  height: 2 * radius,
  opacity,
});

/** A control in its box, and whether the player sees it now. */
function control(props: TouchControlsProps, c: VirtualControl, preview: boolean) {
  if (c.kind === "button") {
    const state = trackButton(props, c.action, c.def);
    const face = () => props.button?.(state) ?? ButtonFace(state, props.content?.[c.action]);
    return { place: state, visible: () => true, face };
  }
  const state = trackStick(props.input, c.def, props.player, preview);
  const face = () => props.stick?.(state) ?? StickFace(state);
  return { place: () => stickPlace(state()), visible: () => state().visible, face };
}

const LAYER: BoxProps = { position: "absolute", inset: 0 };

/**
 * Draws every on-screen control of the actions. Touches on them are the input's business, so they reach the simulation
 * as actions and are in replays. Mount it with `safeArea: false`, as the input places the controls itself.
 */
export function TouchControls(props: TouchControlsProps): UiNode {
  return Box(
    { ...LAYER, hit: "ignoreAll" },
    props.input.virtualControls.map((c) => {
      const { place, visible, face } = control(props, c, false);
      return Show(visible, () =>
        Box(
          {
            ...placed(place),
            opacity: () => place().opacity,
            // It has to stay under the finger.
            transition: "none",
            enter: { opacity: 0, transition: "fast" },
            exit: { opacity: 0, transition: "fast" },
          },
          face(),
        ),
      );
    }),
  );
}

export interface TouchEditorProps extends TouchControlsProps {
  readonly onDone: () => void;
  /** What the parts of its toolbar are called, for assistive technology. */
  readonly labels?: Readonly<
    Record<"size" | "opacity" | "reset" | "done", Reactive<string | undefined>>
  >;
}

/**
 * A screen on which the player drags the on-screen controls to other places and changes their size and opacity. The
 * result is in the bindings of `LiveInput`; save those in `onDone`. Mount it with `safeArea: false`.
 */
export function TouchEditor(props: TouchEditorProps): UiNode {
  const { input, player, onDone, labels } = props;
  const ui = useUi();
  const touch = useTouchSize();
  const bindings = input.bindings(player);
  const { virtualControls } = input;
  const first = virtualControls.find((c) => c.kind === "button") ?? virtualControls[0];
  if (!first) throw new Error("[ui] TouchEditor: no action has an on-screen control");
  const selected = signal(first.action);
  const layout = signal(bindings.touchLayout(first.action));
  const select = (action: string) =>
    batch(() => {
      selected.set(action);
      layout.set(bindings.touchLayout(action));
    });
  const change = (to: { readonly scale?: number; readonly opacity?: number }) => {
    bindings.setTouchLayout(selected.peek(), to);
    layout.set(bindings.touchLayout(selected.peek()));
  };

  const handle = (c: VirtualControl): UiNode => {
    const { place, face } = control(props, c, true);
    const movable = c.kind === "button" || c.def.place !== undefined;
    let grab: { readonly finger: number; readonly x: number; readonly y: number } | undefined;
    const move = (e: UiPointerEvent) => {
      if (!movable || grab?.finger !== e.id) return;
      const { scale } = ui.viewport.peek();
      input.moveControl(c.action, (e.x - grab.x) * scale, (e.y - grab.y) * scale, player);
    };
    const letGo = (e: UiPointerEvent) => {
      if (grab?.finger === e.id) grab = undefined;
    };
    return Box(
      {
        ...placed(place),
        label: c.action,
        focusable: true,
        hitSlop: () => Math.max(8, (touch(0) - Math.min(place().width, place().height)) / 2),
        radius: "full",
        zIndex: () => (selected() === c.action ? 1 : 0),
        transition: "none",
        style: [
          NO_RING,
          () => (selected() === c.action ? { ...FOCUS_RING, outlineColor: "accent" } : {}),
        ],
        focusStyle: FOCUS_RING,
        onPress: () => select(c.action),
        onPointerDown(e) {
          if (grab) return;
          select(c.action);
          e.capture();
          const { x, y } = place();
          grab = { finger: e.id, x: e.x - x, y: e.y - y };
        },
        onPointerMove: move,
        onPointerUp: letGo,
        onPointerCancel: letGo,
      },
      // What is nearly invisible could not be found again.
      Box({ grow: 1, opacity: () => Math.max(0.25, place().opacity), hit: "ignoreAll" }, face()),
    );
  };
  const slider = (icon: "size" | "opacity", min: number, max: number, value: () => number) =>
    Row({ gap: "sm" }, [
      Icon({ name: icon }),
      Slider({
        grow: 1,
        min,
        max,
        step: 0.05,
        value,
        onChange: (v) => change(icon === "size" ? { scale: v } : { opacity: v }),
        format: (v) => `${Math.round(v * 100)}%`,
        ...name(icon),
      }),
    ]);
  const name = (part: "size" | "opacity" | "reset" | "done") => {
    const label = labels?.[part];
    return label === undefined ? {} : { label };
  };
  return FocusScope(
    {
      ...LAYER,
      hit: "block",
      background: "scrim",
      justify: "center",
      align: "center",
      onBack() {
        onDone();
        return true;
      },
    },
    () => [
      virtualControls.map(handle),
      Column(
        {
          width: 260,
          padding: "md",
          gap: "xs",
          radius: "lg",
          background: "surface",
          borderWidth: 1,
          shadow: "lg",
          hit: "block",
        },
        [
          slider("size", 0.5, 2, () => layout().scale),
          slider("opacity", 0, 1, () => layout().opacity),
          Row({ justify: "between", gap: "sm" }, [
            Button(
              {
                variant: "ghost",
                onPress() {
                  bindings.reset("touch");
                  select(selected.peek());
                },
                ...name("reset"),
              },
              Icon({ name: "undo" }),
            ),
            Button(
              { variant: "primary", autoFocus: true, onPress: onDone, ...name("done") },
              Icon({ name: "check" }),
            ),
          ]),
        ],
      ),
    ],
  );
}
