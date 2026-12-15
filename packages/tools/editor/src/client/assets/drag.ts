import { useState, type DragEvent } from "react";

/** Says that a drag of the page is one of files. What they are is in `dragged`, because a browser hides it until the drop. */
const TYPE = "application/x-engine-files";

let dragged: readonly string[] = [];

/** Files of the project are dragged from here: for `onDragStart` of something that is `draggable`. */
export function dragFiles(event: DragEvent, files: readonly string[]): void {
  dragged = files;
  event.dataTransfer.setData(TYPE, "");
  event.dataTransfer.effectAllowed = "copyMove";
  event.currentTarget.addEventListener("dragend", () => (dragged = []), { once: true });
}

/** Turns files from outside the browser, e.g. from the Finder, into files of the project. */
export interface OutsideFiles {
  /** Where files of these types would go. Until the drop the browser hides their names. */
  pathsOf(types: readonly string[]): readonly string[];
  /** Where a file of this name would go. */
  pathOf(name: string): string;
  /** Puts them into the project; the paths they got, which may have another number. */
  add(files: readonly File[]): Promise<readonly string[]>;
}

let outside: OutsideFiles | null = null;

/** Every place that takes files of the project takes those from outside through this, until it returns. */
export function takeOutsideFiles(files: OutsideFiles): () => void {
  outside = files;
  return () => {
    if (outside === files) outside = null;
  };
}

type Accepts = (files: readonly string[]) => boolean;

interface Wanted {
  readonly files: readonly string[];
  /** Files from outside, which have to be added first. */
  readonly from: readonly File[];
}

/** Not those of another window of the browser, which may have another project open. */
function wanted({ dataTransfer }: DragEvent, accepts: Accepts): Wanted | null {
  if (dataTransfer.types.includes(TYPE)) {
    return dragged.length > 0 && accepts(dragged) ? { files: dragged, from: [] } : null;
  }
  if (!outside || !dataTransfer.types.includes("Files")) return null;
  const from = [...dataTransfer.files];
  const files =
    from.length > 0
      ? from.map((file) => (outside as OutsideFiles).pathOf(file.name))
      : outside.pathsOf(
          [...dataTransfer.items].filter((item) => item.kind === "file").map((item) => item.type),
        );
  return files.length > 0 && accepts(files) ? { files, from } : null;
}

/** For `onDragOver`: returns the accepted files hovering over the target, or null. */
export function draggedFilesOver(event: DragEvent, accepts: Accepts): readonly string[] | null {
  const found = wanted(event, accepts);
  if (!found) return null;
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = "copy";
  return found.files;
}

/** For `onDragOver`: whether files that it takes are over it. */
export function areFilesOver(event: DragEvent, accepts: Accepts): boolean {
  return draggedFilesOver(event, accepts) !== null;
}

/** For `onDrop`: hands over the files if it takes them, those from outside once they are in the project. */
export function takeFiles(
  event: DragEvent,
  accepts: Accepts,
  then: (files: readonly string[]) => void,
  onError?: (error: unknown) => void,
): boolean {
  const found = wanted(event, accepts);
  if (!found) return false;
  event.preventDefault();
  event.stopPropagation();
  if (found.from.length === 0) then(found.files);
  else {
    void (outside as OutsideFiles).add(found.from).then((files) => {
      if (files.length > 0) then(files);
    }, onError);
  }
  return true;
}

/** For one place where files can be dropped. `isOver` while it would take what is over it. */
export function useFileDrop(
  accepts: Accepts,
  onDrop: (
    files: readonly string[],
    at: { readonly clientX: number; readonly clientY: number },
  ) => void,
) {
  const [isOver, setOver] = useState(false);
  return {
    isOver,
    handlers: {
      onDragOver: (event: DragEvent) => setOver(areFilesOver(event, accepts)),
      onDragLeave({ currentTarget, relatedTarget }: DragEvent) {
        if (!currentTarget.contains(relatedTarget as Node | null)) setOver(false);
      },
      onDrop(event: DragEvent) {
        setOver(false);
        const { clientX, clientY } = event;
        takeFiles(event, accepts, (files) => onDrop(files, { clientX, clientY }));
      },
    },
  };
}
