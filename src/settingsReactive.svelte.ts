/**
 * @module settingsReactive
 *
 * Svelte 5 reactivity wrapper for Map View plugin settings.
 * Isolates the `$state` rune in a `.svelte.ts` module so non-Svelte TypeScript
 * files can obtain a deeply reactive proxy of `PluginSettings` for UI bindings.
 */
import type { PluginSettings } from './settings';

/**
 * Wraps a plain `PluginSettings` object in a Svelte 5 `$state` proxy so Svelte
 * components automatically react to settings mutations.
 *
 * @param settings Plain plugin settings object to make deeply reactive.
 * @returns Reactive `$state` proxy wrapping `settings`.
 */
export function makeSettingsReactive(settings: PluginSettings): PluginSettings {
    const reactive: PluginSettings = $state(settings);
    return reactive;
}
