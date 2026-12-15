import { PATHS, type IconSource } from "../../ui/icon";

/** Units of the icon grid between two points of a curve. */
const DETAIL = 0.6;

const polylines = new Map<string, readonly (readonly number[])[]>();

/** An icon of the interface as lines, for drawing it in the viewport. x and y around the middle of the 16 px grid. */
export function iconLines(icon: IconSource): readonly (readonly number[])[] {
  const path = typeof icon === "string" ? PATHS[icon] : icon.path;
  let lines = polylines.get(path);
  if (!lines) {
    lines = path.split(/(?=M)/).map((piece) => {
      const element = document.createElementNS("http://www.w3.org/2000/svg", "path");
      element.setAttribute("d", piece);
      const length = element.getTotalLength();
      const count = Math.ceil(length / DETAIL);
      return Array.from({ length: count + 1 }, (_, i) => {
        const { x, y } = element.getPointAtLength((length * i) / count);
        return [x - 8, y - 8];
      }).flat();
    });
    polylines.set(path, lines);
  }
  return lines;
}
