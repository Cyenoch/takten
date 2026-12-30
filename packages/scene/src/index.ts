export {
  bindLevelObjects,
  prefabFamily,
  type LevelRegion,
  type LevelBinding,
  type LevelObject,
} from "./levelObjects";
export {
  changedKeys,
  compareKeys,
  isObject,
  jsonEqual,
  own,
  sortedKeys,
  stringifyCanonical,
  type JsonObject,
  type JsonValue,
} from "./json";
export { fixedArrayEntries, fixedArrayIndex, migrateListCounts } from "./fixedArray";
export {
  DocumentError,
  DocumentIssueSchema,
  formatIssue,
  jsonPointer,
  type DocumentIssue,
} from "./errors";
export {
  documentKind,
  isEntityPath,
  isLocalId,
  isPrefabRef,
  isReservedKey,
  PREFAB_SUFFIX,
  prefabFile,
  SCENE_SUFFIX,
} from "./ids";
export {
  defineAuthoring,
  defineBuiltinAuthoring,
  definePreset,
  type Authoring,
  type GeometryAuthoring3D,
  type ReportResolvedIssue,
  type ComponentSource,
  type Preset,
  type PresetComponents,
  type PresetEntry,
} from "./authoring";
export { FieldContractError } from "./metadata";
export type { Title, TitleHint } from "./titles";
export {
  ComponentRegistry,
  componentFieldValue,
  fieldApplies,
  fieldWriteError,
  isOmittable,
  normalizeField,
  normalizePlayField,
  unknownNames,
  type ComponentAuthoring,
  type ComponentType,
  type FieldCondition,
  type FieldHints,
  type FieldLabel,
  type FieldOperation,
  type FieldType,
  type ListFieldType,
  type Migration,
  type PresetType,
  type RelationAuthoring,
  type RegistryOptions,
  type ScalarFieldType,
} from "./registry";
export {
  changedEntities,
  componentsOf,
  visualComponentsOf,
  bindingOf,
  type EntityDomain,
  type EntityDomainDoc,
  decodeDocument,
  eachComponentIn,
  entitiesOf,
  layerOf,
  normalizeDocument,
  normalizeEntities,
  parseDocument,
  serializeDocument,
  textOf,
  uiOf,
  type ComponentMap,
  type DocumentSet,
  type EntitySource,
  type Layer,
  type SceneUiDeclaration,
  type SourceDocument,
} from "./document";
export {
  mapComponentReferences,
  prefabsUsedBy,
  resolveDocument,
  resolveWithSources,
  type FieldLocation,
  type FieldSource,
  type FieldTrace,
  type Diagnostic,
  type DiagnosticCode,
  type ResolvedDocument,
  type ResolvedEntity,
} from "./resolve";
export {
  buildResolvedScene,
  buildScene,
  compileChanges,
  compilePrefab,
  compilePrefabs,
  compileScene,
  encodeScalar,
  encodeScalarValue,
  type BuildOptions,
  type CompileOptions,
  type ScenePatch,
} from "./compile";
export { patchScene } from "./patch";
export * from "./runtime";
export {
  contentHash,
  loadDocuments,
  migrateDocuments,
  saveDocuments,
  type LoadedDocuments,
  type MigratedFile,
  type SourceFiles,
} from "./files";
export { generatePrefabTypes, prefabName } from "./prefabTypes";
export { generateJsonSchema } from "./jsonSchema";
