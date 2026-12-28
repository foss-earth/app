/**
 * foss-earth/settings: the parameter registry. See docs/proposals/settings.md.
 *
 * `getAppSettings()` is the page's registry with FOSS Earth's catalogue in it.
 * A host registers its own parameters there, under its own id prefix, and
 * draws them with `createParameterSection` from foss-earth/shell.
 */
export { configureAppSettings, getAppSettings, resetAppSettings, type AppSettingsConfig } from "./appSettings";
export {
  createSettingsRegistry,
  SETTINGS_STORAGE_KEY,
  URL_PARAMETER_PREFIX,
  type SettingsRegistry,
  type SettingsRegistryOptions,
  type SettingsStorage,
  type UrlAliasResult,
} from "@g-ai/tabs-ui/settings";
export { FOSS_EARTH_PARAMETERS, VIEWPOINT_SURFACE_LIGHTING_CHOICE } from "./catalogue";
export { TOOLBAR_ACTIVITY_OUTLINE_ID, TOOLBAR_EDIT_PRIORITIES_ID, toolbarPriorityParameterId } from "@foss-earth/toolbar";
export { TOOLBAR_PRIORITIES, type ToolbarItemId } from "./catalogue/interface";
export { BUILT_IN_PRESETS } from "./presets";
export { readDeviceContext } from "./deviceContext";
export {
  formatNumber,
  formatQuantity,
  formatValue,
  isNumberRange,
  parseValue,
  sameValue,
  stringifyValue,
  unitSuffix,
  validateValue,
} from "@g-ai/tabs-ui/settings";
export type {
  AutoSpec,
  BuiltInParameterUnit,
  CustomParameterUnit,
  DerivedDefault,
  DeviceContext,
  ImportResult,
  LegacyMigration,
  NumberRange,
  ParameterBounds,
  ParameterChoice,
  ParameterHome,
  ParameterKind,
  ParameterLayers,
  ParameterProvenance,
  ParameterSpec,
  ParameterState,
  ParameterUnit,
  ParameterValue,
  PresetChange,
  PresetRejection,
  SetResult,
  SettingsExport,
  SettingsFilter,
  SettingsPreset,
} from "@g-ai/tabs-ui/settings";
