import {
  createAssetRenameSchema,
  createEntityRenameSchema,
  createLayoutNameSchema,
} from "../ui/formValidation";
import { t } from "./messages";

export const layoutNameSchema = createLayoutNameSchema({
  empty: t.validation.layoutName,
});

export const entityRenameSchema = createEntityRenameSchema({
  empty: t.validation.emptyName,
  invalid: t.problems.reasons.id,
});

export const assetRenameSchemaFor = (parent: string) =>
  createAssetRenameSchema(
    {
      empty: t.validation.emptyName,
      invalid: t.validation.invalidPath,
    },
    parent,
  );
