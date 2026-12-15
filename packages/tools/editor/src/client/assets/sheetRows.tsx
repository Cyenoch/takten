import { FieldRow, NumberField, type Drag } from "../../ui";
import { useImageSize } from "../imageSize";
import { t } from "../messages";
import { framesOf, sheetOf, type Sheet } from "./sheet";

/** How many columns and rows the image of these frames is cut into. */
export function SheetRows({
  textures,
  onChange,
  onDrag,
}: {
  /** All of one image. */
  readonly textures: readonly string[];
  onChange(textures: readonly string[]): void;
  onDrag(): Drag<readonly string[]>;
}) {
  const image = textures[0]?.split("#")[0] ?? "";
  const size = useImageSize(image);
  const sheet = sheetOf(textures);
  const count = (key: "columns" | "rows") => {
    const cut = (n: number): readonly string[] => {
      const next: Sheet = { columns: 1, rows: 1, ...sheet, image, [key]: n };
      return size ? framesOf(next, size) : textures;
    };
    return (
      <FieldRow>
        <NumberField
          label={t.sheet[key]}
          value={sheet?.[key]}
          placeholder={t.sheet.uneven}
          min={1}
          max={64}
          step={1}
          integer
          readOnly={size === null}
          onChange={(n) => onChange(cut(n))}
          onDrag={() => {
            const drag = onDrag();
            return { ...drag, update: (n) => drag.update(cut(n)) };
          }}
        />
      </FieldRow>
    );
  };
  return (
    <>
      {count("columns")}
      {count("rows")}
    </>
  );
}
