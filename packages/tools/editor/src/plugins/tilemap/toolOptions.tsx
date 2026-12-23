import { t, useEditor, useDocument, useSession, useStore, useUi } from "../../client/api";
import { IconButton, Separator } from "../../ui";
import { ERASER, MODES, toggleErase } from "./actions";
import { selectedTarget } from "./model";
import type { ToolStore } from "./state";

/** What the pointer does, in the bar of the viewport. */
export const toolOptions = (state: ToolStore) =>
  function TileToolOptions() {
    const mode = useStore(state, (s) => s.mode);
    const erase = useStore(state, (s) => s.erase);
    const words = t.tilemap;
    const editor = useEditor();
    useDocument();
    useUi((s) => s.selection);
    useSession((s) => s.data);
    if (!selectedTarget(editor)) return null;
    return (
      <>
        {MODES.map(({ id, shortcut, icon }) => (
          <IconButton
            key={id}
            icon={icon}
            label={words.mode[id]}
            shortcut={shortcut}
            pressed={mode === id}
            onClick={() => state.set({ mode: id })}
          />
        ))}
        <Separator />
        <IconButton
          icon={ERASER.icon}
          label={words.erase}
          shortcut={ERASER.shortcut}
          pressed={erase}
          onClick={() => toggleErase(state)}
        />
      </>
    );
  };
