import { expect, test } from "bun:test";
import {
  motionKind,
  readMotion,
  type ImportedMotionRig,
  type MotionChange,
  type MotionClip,
  type MotionDocument,
} from "@takten/animation/motion";
import { EditSession, projectCommands, type DataRoot } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { motionCommands, motionDependencies } from "./motionCommands";

const swing: MotionClip = {
  name: "Swing",
  scene: "Main",
  duration: 1,
  tracks: [
    {
      target: "hand",
      path: "translation",
      interpolation: "LINEAR",
      keys: [
        { time: 0, value: [0, 0, 0] },
        { time: 1, value: [1, 0, 0] },
      ],
    },
  ],
};
const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
function rig(digest: string, index: number): ImportedMotionRig {
  return {
    kind: "imported",
    digest,
    targets: {
      hand: {
        index,
        label: "Wrist",
        role: "joint",
        scenes: ["Main"],
        skins: [],
        restLocal: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      },
    },
  };
}
for (const authored of [false, true])
  test(
    "cross-model copy rejects stale " +
      (authored ? "drafts" : "absence") +
      " and undoes creation with the take",
    async () => {
      const asset = "art/actor.glb",
        origin = "motions/actor.motion3d.json",
        file = "motions/outfit.motion3d.json";
      const external = new Map([
        [asset, "actor"],
        ["art/outfit.glb", "outfit"],
      ]);
      const source = rig(hash("actor"), 3);
      const input: MotionDocument = {
        version: 1,
        model: "actor.glb",
        rig: source,
        clips: { swing },
        sockets: {},
      };
      const doc: MotionDocument = {
        version: 1,
        model: "outfit.glb",
        rig: rig(hash("outfit"), 6),
        clips: {},
        sockets: {},
      };
      const data = new Map<string, DataRoot>();
      if (authored) data.set(origin, input);
      const registry = new ComponentRegistry();
      const kinds = [motionKind];
      const session = new EditSession({
        registry,
        kinds,
        assetsDir: "art",
        documents: new Map(),
        data,
        commands: projectCommands({ registry, dataKinds: kinds }),
        disk: {
          list: () => [...external.keys()],
          unsaved: () => new Set(),
          saved: () => ({ documents: new Map(), data }),
          version: (path) => external.get(path) ?? null,
          digest(path, draft) {
            const text = draft ?? external.get(path);
            return text === undefined ? null : hash(text);
          },
          isOther: () => false,
          rename: () => {},
          mkdir: () => {},
          removeEmptyFolder: () => {},
        },
      });
      const destination = {
        file,
        digest: doc.rig.kind === "imported" ? doc.rig.digest : "",
        dependencies: { [file]: null },
        doc,
        rebind: null,
      };
      const copy: MotionChange = {
        kind: "copyAction",
        source,
        take: swing,
        name: "Attack",
        clip: "attack",
        scene: "Main",
      };
      const commands = motionCommands(
        destination,
        [copy],
        await motionDependencies(asset, source.digest, origin, data.get(origin)),
      );
      const run = () => session.runBatch(commands, "user:editor");
      for (const changed of [asset, "art/outfit.glb"]) {
        const bytes = external.get(changed)!;
        external.set(changed, "reimported");
        expect(run).toThrow(/changed since inspection/);
        expect(session.data.has(file)).toBe(false);
        external.set(changed, bytes);
      }
      run();
      expect(readMotion(session.data.get(file)).clips.attack!.tracks).toEqual(swing.tracks);
      session.undo("user:editor");
      expect(session.data.has(file)).toBe(false);
      session.run(
        "motion.edit",
        {
          file: origin,
          ...(authored
            ? { changes: [{ kind: "renameClip", clip: "swing", name: "Changed" }] }
            : { create: input }),
        },
        "user:agent",
      );
      expect(run).toThrow(/changed since inspection/);
      expect(session.data.has(file)).toBe(false);
    },
  );
