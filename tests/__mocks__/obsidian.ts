// Minimal stub of the Obsidian API for testing purposes

export class App {
    metadataCache: any = {};
    vault: any = {};
    workspace: any = {};
    fileManager: any = {};
}

export class TFile {
    path: string;
    name: string;
    basename: string;
    extension: string;
    stat: any;
    parent: any;

    constructor(path: string = 'test.md') {
        this.path = path;
        this.name = path.split('/').pop() ?? path;
        this.basename = this.name.replace(/\.[^.]+$/, '');
        this.extension = 'md';
    }
}

export class TAbstractFile {}

export class Component {
    load() {}
    unload() {}
    onload() {}
    onunload() {}
    addChild(_child: any) {}
    removeChild(_child: any) {}
    register(_cb: () => void) {}
    registerEvent(_event: any) {}
    registerDomEvent(..._args: any[]) {}
    registerInterval(_id: number) {}
}

export class Plugin extends Component {
    app: App;
    manifest: any;
    constructor(app: App, manifest: any) {
        super();
        this.app = app;
        this.manifest = manifest;
    }
    loadData(): Promise<any> {
        return Promise.resolve({});
    }
    saveData(_data: any): Promise<void> {
        return Promise.resolve();
    }
    addCommand(_cmd: any) {}
    addSettingTab(_tab: any) {}
    registerView(_type: string, _factory: any) {}
    registerMarkdownPostProcessor(_fn: any) {}
    registerMarkdownCodeBlockProcessor(_lang: string, _fn: any) {}
    registerEditorExtension(_ext: any) {}
    registerObsidianProtocolHandler(_action: string, _fn: any) {}
    registerDomEvent(_target: any, _type: string, _fn: any) {}
}

export class ItemView extends Component {
    app: App;
    leaf: any;
    containerEl: HTMLElement = document.createElement('div');
    constructor(leaf: any) {
        super();
        this.leaf = leaf;
        this.app = leaf?.app ?? new App();
    }
    getViewType(): string {
        return '';
    }
    getDisplayText(): string {
        return '';
    }
    getIcon(): string {
        return '';
    }
}

export class WorkspaceLeaf {
    app: App = new App();
    view: any;
    getViewState() {
        return {};
    }
}

export class MarkdownView {
    file: TFile | null = null;
    editor: any = null;
}

export class Editor {}

export class PopoverSuggest<T> {
    app: App;
    scope: any;
    constructor(app: App, scope?: any) {
        this.app = app;
        this.scope = scope;
    }
    open() {}
    close() {}
    renderSuggestion(_value: T, _el: HTMLElement) {}
    selectSuggestion(_value: T, _evt: MouseEvent | KeyboardEvent) {}
}

export class EditorSuggest<T> extends PopoverSuggest<T> {}

export class AbstractInputSuggest<T> extends PopoverSuggest<T> {}

export class Scope {}

function patchObsidianEl<T extends HTMLElement>(el: T): T {
    const anyEl = el as any;
    anyEl.doc = document;
    anyEl.empty = () => {
        el.replaceChildren();
    };
    anyEl.setText = (text: string) => {
        el.textContent = text;
        return el;
    };
    anyEl.addClass = (cls: string) => {
        for (const part of cls.split(/\s+/).filter(Boolean)) {
            el.classList.add(part);
        }
        return el;
    };
    anyEl.removeClass = (cls: string) => {
        el.classList.remove(cls);
        return el;
    };
    anyEl.toggleClass = (cls: string, force?: boolean) => {
        el.classList.toggle(cls, force);
        return el;
    };
    anyEl.createDiv = (opts?: string | { cls?: string; text?: string }) => {
        const div = patchObsidianEl(document.createElement('div'));
        if (typeof opts === 'string' && opts) (div as any).addClass(opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) (div as any).addClass(opts.cls);
            if (opts.text) div.textContent = opts.text;
        }
        el.appendChild(div);
        return div;
    };
    anyEl.createSpan = (opts?: string | { cls?: string; text?: string }) => {
        const span = patchObsidianEl(document.createElement('span'));
        if (typeof opts === 'string' && opts) (span as any).addClass(opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) (span as any).addClass(opts.cls);
            if (opts.text) span.textContent = opts.text;
        }
        el.appendChild(span);
        return span;
    };
    anyEl.createEl = (
        tag: string,
        opts?: {
            cls?: string;
            text?: string;
            href?: string;
            type?: string;
            attr?: Record<string, string>;
        },
    ) => {
        const child = patchObsidianEl(document.createElement(tag));
        if (opts?.cls) (child as any).addClass(opts.cls);
        if (opts?.text) child.textContent = opts.text;
        if (opts?.href) child.setAttribute('href', opts.href);
        if (opts?.type) child.setAttribute('type', opts.type);
        if (opts?.attr) {
            for (const [k, v] of Object.entries(opts.attr)) {
                child.setAttribute(k, v);
            }
        }
        el.appendChild(child);
        return child;
    };
    anyEl.appendText = (text: string) => {
        el.appendChild(document.createTextNode(text));
    };
    return el;
}

export class TextComponent {
    inputEl: HTMLInputElement = patchObsidianEl(
        document.createElement('input'),
    );
    constructor(containerEl?: HTMLElement) {
        containerEl?.appendChild(this.inputEl);
    }
    getValue() {
        return '';
    }
    setValue(_v: string) {
        return this;
    }
    onChange(_fn: (v: string) => void) {
        return this;
    }
    setPlaceholder(_p: string) {
        return this;
    }
    setDisabled(_d: boolean) {
        return this;
    }
}

export class DropdownComponent {
    selectEl: HTMLSelectElement = patchObsidianEl(
        document.createElement('select'),
    );
    constructor(containerEl?: HTMLElement) {
        containerEl?.appendChild(this.selectEl);
    }
    addOption(_value: string, _display: string) {
        return this;
    }
    addOptions(_options: Record<string, string>) {
        return this;
    }
    getValue() {
        return '';
    }
    setValue(_v: string) {
        return this;
    }
    setDisabled(_d: boolean) {
        return this;
    }
    onChange(_fn: (v: string) => void) {
        return this;
    }
}

export class Notice {
    message: string;
    constructor(message: string, _timeout?: number) {
        this.message = message;
    }
}

export class Menu {
    private hideCallbacks: Array<() => void> = [];
    addItem(_fn: (item: MenuItem) => void) {
        return this;
    }
    onHide(cb: () => void) {
        this.hideCallbacks.push(cb);
    }
    triggerHide() {
        for (const cb of this.hideCallbacks) {
            cb();
        }
    }
    showAtMouseEvent(_ev: MouseEvent) {}
    showAtPosition(_pos: any) {}
}

export class MenuItem {
    setTitle(_t: string) {
        return this;
    }
    setIcon(_i: string) {
        return this;
    }
    onClick(_fn: (ev: any) => void) {
        return this;
    }
}

export class FileView extends ItemView {}

export class BasesView extends Component {
    containerEl: HTMLElement = document.createElement('div');
}

export class MarkdownRenderChild extends Component {
    containerEl: HTMLElement;
    constructor(containerEl: HTMLElement) {
        super();
        this.containerEl = containerEl;
    }
}

export class Modal {
    app: App;
    contentEl: HTMLElement = document.createElement('div');
    constructor(app: App) {
        this.app = app;
    }
    open() {}
    close() {}
    onOpen() {}
    onClose() {}
}

export class SuggestModal<T> extends Modal {
    getSuggestions(_query: string): T[] {
        return [];
    }
    renderSuggestion(_value: T, _el: HTMLElement) {}
    onChooseSuggestion(_item: T, _evt: MouseEvent | KeyboardEvent) {}
}

export class FuzzySuggestModal<T> extends SuggestModal<T> {
    getItems(): T[] {
        return [];
    }
    getItemText(_item: T): string {
        return '';
    }
    onChooseItem(_item: T, _evt: MouseEvent | KeyboardEvent) {}
}

export class Setting {
    containerEl: HTMLElement;
    settingEl: HTMLElement = patchObsidianEl(document.createElement('div'));
    infoEl: HTMLElement = patchObsidianEl(document.createElement('div'));
    nameEl: HTMLElement = patchObsidianEl(document.createElement('div'));
    descEl: HTMLElement = patchObsidianEl(document.createElement('div'));
    controlEl: HTMLElement = patchObsidianEl(document.createElement('div'));
    constructor(container: HTMLElement) {
        this.containerEl = container;
        this.settingEl.className = 'setting-item';
        this.infoEl.appendChild(this.nameEl);
        this.infoEl.appendChild(this.descEl);
        this.settingEl.appendChild(this.infoEl);
        this.settingEl.appendChild(this.controlEl);
        container.appendChild(this.settingEl);
    }
    setHeading() {
        return this;
    }
    setClass(_cls: string) {
        return this;
    }
    setTooltip(_tooltip: string) {
        return this;
    }
    setName(name: string) {
        this.nameEl.textContent = name;
        return this;
    }
    setDesc(desc: string) {
        this.descEl.textContent = desc;
        return this;
    }
    addText(_fn: (t: TextComponent) => void) {
        _fn(new TextComponent());
        return this;
    }
    addTextArea(_fn: (t: any) => void) {
        const inputEl = patchObsidianEl(document.createElement('textarea'));
        this.controlEl.appendChild(inputEl);
        let onChangeCb: ((value: string) => unknown) | null = null;
        inputEl.addEventListener('input', () => {
            void onChangeCb?.(inputEl.value);
        });
        const area: any = {
            inputEl,
            setPlaceholder: (p: string) => {
                inputEl.placeholder = p;
                return area;
            },
            setValue: (v: string) => {
                inputEl.value = v;
                return area;
            },
            setDisabled: (d: boolean) => {
                inputEl.disabled = Boolean(d);
                return area;
            },
            onChange: (cb: (value: string) => unknown) => {
                onChangeCb = cb;
                return area;
            },
        };
        _fn(area);
        return this;
    }
    addSlider(_fn: (s: any) => void) {
        const slider: any = {
            setLimits: () => slider,
            setValue: () => slider,
            setDynamicTooltip: () => slider,
            onChange: () => slider,
        };
        _fn(slider);
        return this;
    }
    addToggle(_fn: (t: any) => void) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        this.controlEl.appendChild(input);
        let onChangeCb: ((value: boolean) => unknown) | null = null;
        input.addEventListener('change', () => {
            void onChangeCb?.(input.checked);
        });
        const toggle: any = {
            toggleEl: input,
            setValue: (v: boolean) => {
                input.checked = Boolean(v);
                return toggle;
            },
            setDisabled: (d: boolean) => {
                input.disabled = Boolean(d);
                return toggle;
            },
            setTooltip: () => toggle,
            onChange: (cb: (value: boolean) => unknown) => {
                onChangeCb = cb;
                return toggle;
            },
        };
        _fn(toggle);
        return this;
    }
    addButton(_fn: (b: any) => void) {
        const btn: any = {
            setButtonText: () => btn,
            setCta: () => btn,
            setIcon: () => btn,
            setDisabled: () => btn,
            setTooltip: () => btn,
            onClick: () => btn,
        };
        _fn(btn);
        return this;
    }
    addDropdown(_fn: (d: any) => void) {
        const selectEl = patchObsidianEl(document.createElement('select'));
        const dropdown: any = {
            selectEl,
            addOption: () => dropdown,
            setValue: () => dropdown,
            setDisabled: () => dropdown,
            onChange: () => dropdown,
        };
        _fn(dropdown);
        return this;
    }
}

export class PluginSettingTab {
    app: App;
    plugin: any;
    containerEl: HTMLElement = document.createElement('div');
    constructor(app: App, plugin: any) {
        this.app = app;
        this.plugin = plugin;
    }
    display() {}
    hide() {}
}

export const Platform = {
    isMobile: false,
    isDesktop: true,
    isDesktopApp: true,
    isMacOS: false,
    isIosApp: false,
    isAndroidApp: false,
};

export async function requestUrl(_request: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    contentType?: string;
    throw?: boolean;
}): Promise<{
    status: number;
    headers: Record<string, string>;
    arrayBuffer: ArrayBuffer;
    json: unknown;
    text: string;
}> {
    return {
        status: 200,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        json: {},
        text: '{}',
    };
}

export function getAllTags(_cache: any): string[] {
    return [];
}

export function getFrontMatterInfo(_content: string) {
    return { frontmatter: '', contentStart: 0, exists: false, from: 0, to: 0 };
}

export function parseLinktext(_linktext: string) {
    return { path: _linktext, subpath: '' };
}

export function resolveSubpath(_cache: any, _subpath: string): null {
    return null;
}

export type SplitDirection = 'horizontal' | 'vertical';
export type EditorPosition = { line: number; ch: number };
export type CachedMetadata = {
    frontmatter?: Record<string, any>;
    tags?: any[];
    links?: any[];
    frontmatterLinks?: any[];
    headings?: any[];
    blocks?: Record<string, any>;
    embeds?: any[];
};
export type HeadingCache = {
    heading: string;
    level: number;
    position: {
        start: { offset: number; line: number };
        end: { offset: number; line: number };
    };
};
export type BlockCache = {
    id: string;
    position: { start: { offset: number }; end: { offset: number } };
};
export type FrontMatterCache = Record<string, any>;
export type FrontmatterLinkCache = {
    key: string;
    link: string;
    displayText?: string;
};
export type LinkCache = {
    link: string;
    original: string;
    displayText?: string;
    position: any;
};
export type ReferenceCache = {
    link: string;
    original: string;
    displayText?: string;
    position: any;
};
export type MarkdownFileInfo = Record<string, unknown>;
export type ObsidianProtocolData = Record<string, string>;
export type MarkdownPostProcessorContext = {
    docId: string;
    sourcePath: string;
    frontmatter: any;
    addChild(_child: any): void;
    getSectionInfo(_el: HTMLElement): any;
};
export type ViewState = Record<string, unknown>;
