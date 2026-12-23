import * as stylex from "@stylexjs/stylex";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEditor } from "../../client/api";
import { Button, IconButton } from "../../ui";
import { loadCharacter, voxelCharacter } from "./motionAssets";
import { motionScene, type SceneState } from "./motionScene";
import { styles } from "./motionUi";
import { inspect, type Source } from "./motionSource";

export function MotionViewport({
  children,
  source,
  equipment,
  state,
  message,
  dismiss,
  toggle,
  showPath,
  showGhosts,
}: {
  children?: React.ReactNode;
  source: Source;
  equipment: string;
  state: SceneState;
  message: string;
  dismiss(): void;
  toggle(option: "xray" | "isolate" | "ghosts" | "path"): void;
  showPath: boolean;
  showGhosts: boolean;
}) {
  const editor = useEditor();
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof motionScene> | null>(null);
  const [status, setStatus] = useState<string>("");
  const [attachmentError, setAttachmentError] = useState("");
  const { digest, doc, revision, scenes, voxel } = source;
  const model = doc.model;
  const index = scenes.indexOf(state.scene);
  const installed = useRef("");
  useLayoutEffect(() => {
    let view: ReturnType<typeof motionScene>;
    try {
      view = motionScene(canvas.current!);
    } catch (error) {
      setStatus(String(error));
      return;
    }
    scene.current = view;
    return () => {
      view.dispose();
      scene.current = null;
      installed.current = "";
    };
  }, []);
  useLayoutEffect(() => scene.current?.update(state), [state]);
  useEffect(() => {
    const view = scene.current;
    const identity = digest + ":" + index;
    if (!view || source.conflict || installed.current === identity) return;
    const abort = new AbortController();
    const { signal } = abort;
    setStatus("Loading model…");
    async function load() {
      const asset = voxel
        ? voxelCharacter(voxel)
        : await loadCharacter(
            await editor.service.modelSource({ model, expectedRevision: revision }, signal),
            index,
            signal,
          );
      if (signal.aborted) {
        asset.dispose();
        return;
      }
      view!.replace(asset);
      installed.current = identity;
      setStatus("");
    }
    void load().catch((error) => {
      if (!signal.aborted) setStatus(String(error));
    });
    return () => abort.abort();
  }, [digest, editor, index, model, revision, voxel, source.conflict]);
  useEffect(() => {
    const view = scene.current;
    if (!view || !equipment) return;
    const abort = new AbortController();
    const { signal } = abort;
    setAttachmentError("");
    async function attach() {
      const accessory = await inspect(editor, equipment, signal, revision);
      const asset = accessory.voxel
        ? voxelCharacter(accessory.voxel)
        : await loadCharacter(
            await editor.service.modelSource(
              { model: equipment, expectedRevision: revision },
              signal,
            ),
            accessory.scenes.indexOf(accessory.defaultScene),
            signal,
          );
      if (signal.aborted) {
        asset.dispose();
        return;
      }
      view!.attach(asset);
    }
    void attach().catch((error) => {
      if (!signal.aborted) setAttachmentError(String(error));
    });
    return () => {
      abort.abort();
      if (scene.current === view) view.attach();
    };
  }, [editor, equipment, revision]);
  const notice = status || message || (equipment && attachmentError);
  return (
    <div {...stylex.props(styles.stage)}>
      <canvas aria-label="Model pose" tabIndex={0} ref={canvas} {...stylex.props(styles.canvas)} />
      <div
        {...stylex.props(styles.strip)}
        style={{ position: "absolute", top: 6, left: 6, right: 6 }}
      >
        <IconButton label="Frame model" icon="frame" onClick={() => scene.current?.frame()} />
        <Button disabled={!state.selected} onClick={() => scene.current?.frame(true)}>
          Focus
        </Button>
        <Button pressed={state.xray} onClick={() => toggle("xray")}>
          X-ray
        </Button>
        <Button pressed={state.isolate} onClick={() => toggle("isolate")}>
          Isolate
        </Button>
        <Button pressed={showGhosts} onClick={() => toggle("ghosts")}>
          Ghosts
        </Button>
        <Button pressed={showPath} onClick={() => toggle("path")}>
          Path
        </Button>
      </div>
      {children}
      {notice && (
        <div role="status" {...stylex.props(styles.toast, styles.strip)}>
          <span {...stylex.props(styles.fill)}>{notice}</span>
          {!status && (
            <IconButton
              icon="close"
              label="Dismiss"
              onClick={() => {
                dismiss();
                setAttachmentError("");
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
