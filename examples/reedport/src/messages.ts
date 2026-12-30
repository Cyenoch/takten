import { defineI18n } from "@takten/i18n";
import {
  localePaths,
  localeSubpackages,
  sourceCatalog,
  type MessageParamsMap,
} from "@project/messages";
export const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: sourceCatalog,
  locales: localePaths,
  subpackages: localeSubpackages,
});
