/**
 * Browser-safe Effect plugin primitives (`PluginHost`, `definePlugin`, `ScopedRegistry`).
 * Re-exported separately from `@takten/tools-host` so browser bundles (such as the editor client)
 * can use the plugin host without pulling in Node/Bun host services.
 */
export {
  definePlugin,
  PluginConfigError,
  PluginDependencyError,
  PluginHost,
  PluginLoadError,
  type AnyServiceKey,
  type AnyToolPlugin,
  type FailedPluginInfo,
  type PluginConfigIssue,
  type PluginDependencyReason,
  type PluginHostError,
  type PluginHostService,
  type PluginReloadUpdate,
  type PluginSpec,
  type ToolPlugin,
} from "./effectPlugin";
export { DuplicateRegistrationError, ScopedRegistry } from "./effectRegistry";
