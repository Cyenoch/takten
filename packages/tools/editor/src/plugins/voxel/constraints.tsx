import * as stylex from "@stylexjs/stylex";
import { thresholds } from "@takten/voxel/mesh";
import type { VoxelDocument, VoxelPoint, VoxelProfile } from "@takten/voxel";
import { useState } from "react";
import { Button, FieldLabel, IconButton, Select } from "../../ui";
import { Coordinates, NumberControl, styles, words, zero } from "./controls";

export function Constraints({
  doc,
  profile,
  change,
}: {
  doc: VoxelDocument;
  profile: VoxelProfile;
  change(next: VoxelProfile): void;
}) {
  const [min, setMin] = useState<VoxelPoint>(zero);
  const [max, setMax] = useState<VoxelPoint>(doc.size);
  const [a, setA] = useState(doc.order[0] ?? "");
  const [b, setB] = useState(doc.order[1] ?? "");
  const [minFaces, setMinFaces] = useState(1);
  const contacts = profile.contacts ?? [];
  const choices = doc.order.map((value) => ({ value, title: doc.parts[value]!.label ?? value }));
  return (
    <details>
      <summary>{words.constraints}</summary>
      <div {...stylex.props(styles.column)}>
        {profile.mode === "fit" &&
          (["minIou", "maxVolumeChange", "maxColorMismatch", "maxDepthDelta"] as const).map(
            (key) => {
              const cells = key === "maxDepthDelta";
              return (
                <NumberControl
                  key={key}
                  label={words[key]}
                  min={0}
                  max={cells ? Math.max(...doc.size) : 1}
                  step={cells ? 1 : 0.01}
                  value={profile[key] ?? thresholds[key]}
                  onChange={(value) => change({ ...profile, [key]: value })}
                />
              );
            },
          )}
        <Coordinates label={words.min} value={min} min={0} onChange={setMin} />
        <Coordinates label={words.max} value={max} min={1} onChange={setMax} />
        {(["clearances", "fitRegions"] as const).map((key) => {
          const regions = profile[key] ?? [];
          return (
            <div key={key} {...stylex.props(styles.column)}>
              <Button onClick={() => change({ ...profile, [key]: [...regions, { min, max }] })}>
                {words[key]}
              </Button>
              {regions.map((box, i) => (
                <div key={i} {...stylex.props(styles.line)}>
                  <span {...stylex.props(styles.grow, styles.hint)}>
                    {box.min.join(", ")} → {box.max.join(", ")}
                  </span>
                  <IconButton
                    icon="close"
                    label={words.remove}
                    onClick={() => {
                      const next = { ...profile };
                      if (regions.length === 1) delete next[key];
                      else next[key] = regions.filter((_, index) => i !== index);
                      change(next);
                    }}
                  />
                </div>
              ))}
            </div>
          );
        })}
        {choices.length >= 2 && (
          <>
            <FieldLabel>{words.contacts}</FieldLabel>
            <div {...stylex.props(styles.pair)}>
              <Select label={words.contacts + " A"} items={choices} value={a} onChange={setA} />
              <Select label={words.contacts + " B"} items={choices} value={b} onChange={setB} />
            </div>
            <NumberControl
              label={words.minFaces}
              min={1}
              max={Number.MAX_SAFE_INTEGER}
              value={minFaces}
              onChange={setMinFaces}
            />
            <Button
              disabled={a === b}
              onClick={() => change({ ...profile, contacts: [...contacts, { a, b, minFaces }] })}
            >
              {words.requireContact}
            </Button>
            {contacts.map((pair, i) => (
              <div key={i} {...stylex.props(styles.line)}>
                <span {...stylex.props(styles.grow, styles.hint)}>
                  {pair.a} ↔ {pair.b} ≥ {pair.minFaces}
                </span>
                <IconButton
                  icon="close"
                  label={words.remove}
                  onClick={() =>
                    change({ ...profile, contacts: contacts.filter((_, index) => index !== i) })
                  }
                />
              </div>
            ))}
          </>
        )}
      </div>
    </details>
  );
}
