import {
  onCleanup,
  read,
  signal,
  untrack,
  watch,
  type Reactive,
  Box,
  type BoxProps,
  useTouchSize,
  Icon,
  animate,
  typewriter,
  type Playback,
  type UiNode,
  Text,
  type TextProps,
} from "@takten/ui";

import type { TypewriterRevealEffect } from "@takten/text";

/** Seconds to wait after a character. */
const pauseAfter = (character: string): number => {
  if (",，、;；:：".includes(character)) return 0.12;
  return ".。!！?？…".includes(character) ? 0.25 : 0;
};

export interface DialogueProps extends Omit<BoxProps, "onPress"> {
  /** What is being said. Another one starts typing at once. */
  readonly line: Reactive<string>;
  /** Pressed after the whole line was there. */
  readonly onNext: () => void;
  /** Characters per second. Default 30. */
  readonly speed?: number;
  /** Seconds to wait after a character. Default: 0.12 after a comma, 0.25 after the end of a sentence. */
  readonly pause?: (character: string) => number;
  /** For a voice. Not called for what a press shows at once. */
  readonly onCharacter?: (character: string) => void;
  readonly revealEffect?: TypewriterRevealEffect;
  readonly revealDuration?: number;
  readonly text?: TextProps;
}

/**
 * A line that types itself. The first press shows all of it, the next one goes on. Put it into a `FocusScope`, with the
 * answers if there are any, so that keyboard and gamepad are not the game's meanwhile.
 */
export function Dialogue(props: DialogueProps): UiNode {
  const {
    line,
    onNext,
    speed = 30,
    pause = pauseAfter,
    onCharacter,
    revealEffect,
    revealDuration,
    text,
    ...box
  } = props;
  const complete = signal(false);
  const touch = useTouchSize();
  const words = Text(line, text);
  let typing: Playback | undefined;
  watch(() => {
    read(line);
    untrack(() => {
      complete.set(false);
      const run = typewriter(words, {
        speed,
        pause,
        ...(onCharacter && { onCharacter }),
        ...(revealEffect !== undefined && { revealEffect }),
        ...(revealDuration !== undefined && { revealDuration }),
      });
      typing = run;
      void run.finished.then((arrived) => {
        if (arrived && typing === run) complete.set(true);
      });
    });
  });
  onCleanup(() => typing?.stop());
  const more = Icon({
    name: "chevronDown",
    size: 20,
    alignSelf: "end",
    opacity: () => (complete() ? 1 : 0),
    transition: "fast",
  });
  animate(more, { y: [-2, 3] }, { duration: 0.5, ease: "sineInOut", loop: "alternate" });
  const node = Box(
    {
      role: "button",
      autoFocus: true,
      pressSound: false,
      leastSize: () => touch(0),
      padding: "md",
      gap: "xs",
      radius: "lg",
      background: "surface",
      ...box,
      onPress() {
        if (complete.peek()) onNext();
        else {
          typing?.finish();
          complete.set(true);
        }
      },
    },
    [words, more],
  );
  node.harmless = true;
  return node;
}
