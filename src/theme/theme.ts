/** Earth host binding for the public UI controller; no eager import setup. */
import { createThemeController, createUiTypeController, type ThemeController, type GlobeTheme } from "@g-ai/tabs-ui/browser";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { getAppSettings } from "../settings/appSettings";
export type { GlobeTheme } from "@g-ai/tabs-ui/browser";
let current: { settings: SettingsRegistry; controller: ThemeController } | null = null;
export function bindEarthTheme(settings: SettingsRegistry, document: Document): ThemeController {
  if (current?.settings === settings) return current.controller;
  current?.controller.dispose();
  const host = document.defaultView;
  const controller = createThemeController(settings, { root: document.documentElement,
    onChange: theme => host?.dispatchEvent(new CustomEvent("foss-earth:theme-change", { detail: theme })) });
  const type = createUiTypeController(settings, document.documentElement);
  const bound = { ...controller, dispose() { if (current?.controller === bound) current = null; type.dispose(); controller.dispose(); } };
  current = { settings, controller: bound };
  return bound;
}
const theme = () => bindEarthTheme(getAppSettings(), document);
export const getTheme = (): GlobeTheme => theme().getTheme();
export const setTheme = (value: GlobeTheme): void => theme().setTheme(value);
export const toggleTheme = (): GlobeTheme => theme().toggleTheme();
export const onThemeChange = (listener: (value: GlobeTheme) => void): (() => void) => theme().onThemeChange(listener);
