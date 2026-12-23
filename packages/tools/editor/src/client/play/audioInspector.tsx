import * as stylex from "@stylexjs/stylex";
import type { AudioMixerApi, SourceEvidence } from "@takten/audio";
import { useEffect, useState } from "react";

import { Button } from "../../ui/button";
import { color, font, size, space } from "../../ui/tokens.stylex";
import { play } from "../messages/play";

const styles = stylex.create({
  panel: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    alignItems: "baseline",
    columnGap: space.l,
    rowGap: space.s,
    paddingInline: size.inset,
    paddingBottom: size.inset,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    color: color.muted,
  },
  heading: {
    gridColumn: "1 / -1",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    fontWeight: font.strong,
    color: color.ink,
  },
  value: { color: color.ink, overflowWrap: "anywhere", textAlign: "end" },
});

const labels = play.audio;
const percent = (gain: number) => `${Math.round(gain * 100)}%`;

export function AudioInspector({
  mixer,
  source,
  paused,
}: {
  mixer: AudioMixerApi;
  source: SourceEvidence;
  paused: boolean;
}) {
  const [stop, setStop] = useState<(() => void) | null>(null);
  useEffect(() => () => stop?.(), [stop]);
  const { dimension, world, entity, location, obstruction, disposition, rate, gain, output } =
    source;
  const { listener, pan, distance } = location;
  const listenerName = listener
    ? `${labels.world[listener.world]} · ${listener.entity === undefined ? labels.seat(listener.seat) : "#" + listener.entity}`
    : location.gain
      ? labels.centered
      : labels.unavailable;
  const hit = obstruction.obstacle === undefined ? "" : ` #${obstruction.obstacle}`;
  const age = obstruction.age === undefined ? "" : ` · ${labels.age(obstruction.age)}`;
  const value = stylex.props(styles.value);
  return (
    <section {...stylex.props(styles.panel)} aria-label={labels.title}>
      <div {...stylex.props(styles.heading)}>
        <span>
          {dimension.toUpperCase()} · {labels.state[disposition]}
        </span>
        <Button
          disabled={!paused || gain === 0}
          pressed={!!stop}
          onClick={() => {
            if (stop) stop();
            else {
              const end = mixer.audition(entity, dimension, world, () => setStop(null));
              if (end) setStop(() => end);
            }
          }}
        >
          {stop ? labels.stop : labels.audition}
        </Button>
      </div>
      <span>{labels.listener}</span>
      <span {...value}>{listenerName}</span>
      <span>{labels.distance}</span>
      <span {...value}>
        {distance.toFixed(2)} {dimension === "3d" ? "m" : "px"} · {percent(location.gain)}
      </span>
      <span>{labels.obstruction}</span>
      <span {...value}>
        {labels.status[obstruction.status]}
        {hit}
        {age}
      </span>
      <span>{labels.mix}</span>
      <span {...value}>
        {percent(gain)} · {pan.toFixed(2)}
      </span>
      <span>{labels.output}</span>
      <span {...value}>
        {output.path} · {output.pan}
      </span>
      <span>{labels.rate}</span>
      <span {...value}>
        {rate.toFixed(2)}×{output.rate ? "" : labels.fixed} · {output.recovery}
      </span>
    </section>
  );
}
