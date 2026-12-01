/**
 * @module svelte
 *
 * Bridge between Obsidian's `Modal` API and Svelte components.
 * Hosts Svelte 4/5 components inside standard Obsidian modal dialogs with
 * consistent plugin context props and automatic unmount cleanup.
 */
import { App, Modal } from 'obsidian';
import MapViewPlugin from 'src/main';
import { type PluginSettings } from 'src/settings';
import { type Component, mount, type SvelteComponent, unmount } from 'svelte';

type ModalComponent =
    | typeof SvelteComponent<Record<string, unknown>>
    | Component<Record<string, unknown>>;

/**
 * Obsidian `Modal` subclass that mounts a Svelte component into `contentEl`
 * when opened and unmounts it cleanly when closed.
 */
export class SvelteModal extends Modal {
    private plugin: MapViewPlugin;
    private settings: PluginSettings;
    private unmountComponent: () => void;
    private component: ModalComponent;
    private extraProps: Record<string, unknown>;

    /**
     * Creates a modal configured to render the given Svelte component.
     *
     * @param component Svelte component constructor or Svelte 5 component function to mount.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance passed as the `plugin` prop.
     * @param settings Plugin settings passed as the `settings` prop.
     * @param extraProps Additional component props merged after the default `app`, `plugin`, `settings`, and `close` props (can override defaults if keys collide).
     * @param extraModalClasses Optional CSS classes added to `this.modalEl`.
     * @param extraContentClasses Optional CSS classes added to `this.contentEl`.
     */
    constructor(
        component: ModalComponent,
        app: App,
        plugin: MapViewPlugin,
        settings: PluginSettings,
        extraProps: Record<string, unknown> = {},
        extraModalClasses: string[] = [],
        extraContentClasses: string[] = [],
    ) {
        super(app);
        this.plugin = plugin;
        this.settings = settings;
        this.component = component;
        this.extraProps = extraProps;
        this.modalEl.classList.add(...extraModalClasses);
        this.contentEl.classList.add(...extraContentClasses);
    }

    /**
     * Mounts the configured Svelte component into `this.contentEl` with `app`,
     * `plugin`, `settings`, a `close` callback, and `extraProps`.
     */
    onOpen() {
        const component = mount(this.component, {
            target: this.contentEl,
            props: {
                app: this.app,
                plugin: this.plugin,
                settings: this.settings,
                close: () => this.close(),
                ...this.extraProps,
            },
        });
        this.unmountComponent = () => {
            void unmount(component);
        };
    }

    /**
     * Unmounts the Svelte component when the Obsidian modal closes.
     */
    onClose() {
        this.unmountComponent();
    }
}
