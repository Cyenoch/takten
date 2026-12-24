import type { JoystickDef, LiveInput } from "@takten/input";

import {
  onCleanup,
  signal,
  untrack,
  type ReadSignal,
  Box,
  type BoxProps,
  Show,
  useUi,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { onPlace, setPlaced } from "@takten/ui/compose";

/** An on-screen stick as it is now, in UI units. */
export interface StickState {
  readonly visible: boolean;
  /** A finger is on it. */
  readonly active: boolean;
  /** Centre of the base, on the screen. */
  readonly base: { readonly x: number; readonly y: number };
  /** From there to the centre of the knob, at most `radius`. */
  readonly push: { readonly x: number; readonly y: number };
  readonly radius: number;
  readonly opacity: number;
}

/** `preview`: a floating stick is also there without a finger, in the middle of where it can appear. */
export function trackStick(
  input: LiveInput,
  stick: JoystickDef,
  player: number | undefined,
  preview: boolean,
): ReadSignal<StickState> {
  const ui = useUi();
  const current = (): StickState => {
    const { visible, active, base, knob, radius, opacity } = input.joystick(stick, player);
    const { scale: k, width, height } = ui.viewport.peek();
    const { region: r } = stick;
    return {
      visible: visible || preview,
      active,
      base:
        visible || !preview
          ? { x: base.x / k, y: base.y / k }
          : { x: (r.x + r.width / 2) * width, y: (r.y + r.height / 2) * height },
      push: { x: (knob.x - base.x) / k, y: (knob.y - base.y) / k },
      radius: radius / k,
      opacity,
    };
  };
  const state = signal(current());
  onCleanup(
    ui.onFrame(() => {
      const next = current();
      const last = state.peek();
      // While it fades out it stays where the finger left it.
      if (!next.visible) {
        if (last.visible) state.set({ ...last, visible: false });
        return;
      }
      const same =
        last.visible &&
        last.active === next.active &&
        last.base.x === next.base.x &&
        last.base.y === next.base.y &&
        last.push.x === next.push.x &&
        last.push.y === next.push.y &&
        last.radius === next.radius &&
        last.opacity === next.opacity;
      if (!same) state.set(next);
    }),
  );
  return state;
}

const KNOB = 0.45;

/** Fills a box as large as the stick. */
export function StickFace(
  state: ReadSignal<StickState>,
  looks: { readonly baseStyle?: BoxProps; readonly knobStyle?: BoxProps } = {},
): UiNode {
  const ui = useUi();
  const inset = () => state().radius * (1 - KNOB);
  const knob = Box({
    position: "absolute",
    inset,
    radius: "full",
    background: "#ffffffcc",
    shadow: "sm",
    ...looks.knobStyle,
  });
  onCleanup(
    onPlace(ui, () => {
      const { x, y } = untrack(() => state().push);
      setPlaced(knob, { x, y });
    }),
  );
  return Box({ grow: 1 }, [
    Box({
      position: "absolute",
      inset: 0,
      radius: "full",
      background: "#00000040",
      borderWidth: 2,
      borderColor: "#ffffff80",
      ...looks.baseStyle,
    }),
    knob,
  ]);
}

export interface JoystickProps {
  /** The stick of a vector action. */
  readonly stick: JoystickDef;
  /** `app.get(LiveInput)`. */
  readonly input: LiveInput;
  readonly player?: number;
  readonly baseStyle?: BoxProps;
  readonly knobStyle?: BoxProps;
}

/**
 * Draws one stick of `@takten/input`, a floating one while a finger is on it. Mount it with `safeArea: false`.
 * `TouchControls` draws all controls.
 */
export function Joystick(props: JoystickProps): UiChild {
  const ui = useUi();
  const state = trackStick(props.input, props.stick, props.player, false);
  return Show(
    () => state().visible,
    () => {
      const root = Box(
        {
          position: "absolute",
          left: 0,
          top: 0,
          width: () => 2 * state().radius,
          height: () => 2 * state().radius,
          hit: "ignoreAll",
          opacity: () => state().opacity,
          transition: "none",
          enter: { opacity: 0, transition: "fast" },
          exit: { opacity: 0, transition: "fast" },
        },
        StickFace(state, props),
      );
      onCleanup(
        onPlace(ui, () => {
          const s = untrack(() => state());
          setPlaced(root, { x: s.base.x - s.radius, y: s.base.y - s.radius });
        }),
      );
      return root;
    },
  );
}
