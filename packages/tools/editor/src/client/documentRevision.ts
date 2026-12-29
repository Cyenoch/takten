import type { EditorService } from "./editor";

/** Freeze the session revision only while the resource and the local undo position still match. */
export function documentRevision(
  editor: EditorService,
  file: string,
  base: object,
  revision: number,
  conflict: string,
): Promise<string> {
  const check = () => {
    const { status, data } = editor.connection.state;
    if (status.revision !== revision || !Object.is(data.get(file), base)) throw new Error(conflict);
  };
  check();
  return editor.connection.request({ type: "list" }).then((listing) => {
    check();
    return listing.revision;
  });
}
