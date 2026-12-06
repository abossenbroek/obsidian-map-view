/**
 * @module check-ios-compat
 *
 * Automated iOS / WKWebView compatibility smoke test for the built plugin bundle (`dist/main.js`).
 *
 * Verifies:
 * 1. `manifest.json` declares `isDesktopOnly === false`.
 * 2. `dist/main.js` contains zero regex lookbehinds (`(?<=` / `(?<!`) in regex literals
 *    (which throw `SyntaxError` on iOS < 16.4 Safari/WKWebView).
 * 3. `dist/main.js` contains zero top-level Node-only `require(...)` calls
 *    (`fs`, `path`, `os`, `child_process`, `crypto`, `http`, `https`, or `node:*`).
 * 4. `dist/main.js` parses and exports the default `MapViewPlugin` class cleanly inside
 *    a sandboxed VM with zero Node globals (plus macOS JavaScriptCore `jsc` when available).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');
const BUNDLE_PATH = path.join(ROOT, 'dist', 'main.js');
const JSC_BIN =
    '/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc';

const ALLOWED_EXTERNALS = new Set([
    'obsidian',
    '@codemirror/view',
    '@codemirror/state',
    'codemirror',
]);

const FORBIDDEN_NODE_BUILTINS = new Set([
    'fs',
    'fs/promises',
    'path',
    'os',
    'child_process',
    'crypto',
    'http',
    'https',
    'node:fs',
    'node:fs/promises',
    'node:path',
    'node:os',
    'node:child_process',
    'node:crypto',
    'node:http',
    'node:https',
]);

/**
 * Check `manifest.json` declares mobile support (`isDesktopOnly === false`).
 * @returns {string[]} List of error messages (empty on success).
 */
function checkManifest() {
    const errors = [];
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    if (manifest.isDesktopOnly !== false) {
        errors.push(
            `manifest.json must have isDesktopOnly === false (got ${JSON.stringify(manifest.isDesktopOnly)})`,
        );
    }
    return errors;
}

/**
 * Scan the built bundle using the TypeScript lexical scanner for regex lookbehinds
 * and forbidden Node-only `require(...)` calls.
 * @param {string} source Bundle JavaScript source text.
 * @returns {{ lookbehinds: string[]; nodeRequires: string[] }} Detected violations.
 */
function scanBundleTokens(source) {
    const lookbehinds = [];
    const nodeRequires = [];
    const scanner = ts.createScanner(
        ts.ScriptTarget.ES2022,
        true,
        ts.LanguageVariant.Standard,
        source,
    );

    let prevToken = ts.SyntaxKind.Unknown;
    let prevText = '';
    let prevPrevText = '';

    let token = scanner.scan();
    while (token !== ts.SyntaxKind.EndOfFileToken) {
        if (
            token === ts.SyntaxKind.SlashToken ||
            token === ts.SyntaxKind.SlashEqualsToken
        ) {
            const canStartRegex =
                prevToken === ts.SyntaxKind.Unknown ||
                prevToken === ts.SyntaxKind.OpenParenToken ||
                prevToken === ts.SyntaxKind.OpenBracketToken ||
                prevToken === ts.SyntaxKind.OpenBraceToken ||
                prevToken === ts.SyntaxKind.CommaToken ||
                prevToken === ts.SyntaxKind.SemicolonToken ||
                prevToken === ts.SyntaxKind.ColonToken ||
                prevToken === ts.SyntaxKind.QuestionToken ||
                prevToken === ts.SyntaxKind.EqualsToken ||
                prevToken === ts.SyntaxKind.ExclamationToken ||
                prevToken === ts.SyntaxKind.AmpersandAmpersandToken ||
                prevToken === ts.SyntaxKind.BarBarToken ||
                prevToken === ts.SyntaxKind.QuestionQuestionToken ||
                prevToken === ts.SyntaxKind.ReturnKeyword ||
                prevToken === ts.SyntaxKind.CaseKeyword ||
                prevToken === ts.SyntaxKind.ThrowKeyword ||
                prevToken === ts.SyntaxKind.InKeyword ||
                prevToken === ts.SyntaxKind.OfKeyword ||
                prevToken === ts.SyntaxKind.TypeOfKeyword ||
                prevToken === ts.SyntaxKind.VoidKeyword ||
                prevToken === ts.SyntaxKind.DeleteKeyword ||
                prevToken === ts.SyntaxKind.NewKeyword ||
                prevToken === ts.SyntaxKind.EqualsGreaterThanToken;
            if (canStartRegex) {
                const reToken = scanner.reScanSlashToken();
                if (reToken === ts.SyntaxKind.RegularExpressionLiteral) {
                    const reText = scanner.getTokenText();
                    if (reText.includes('(?<=') || reText.includes('(?<!')) {
                        lookbehinds.push(reText.slice(0, 80));
                    }
                    prevPrevText = prevText;
                    prevText = reText;
                    prevToken = reToken;
                    token = scanner.scan();
                    continue;
                }
            }
        }

        const text = scanner.getTokenText();
        if (
            token === ts.SyntaxKind.StringLiteral &&
            prevToken === ts.SyntaxKind.OpenParenToken &&
            prevPrevText === 'require'
        ) {
            const spec = scanner.getTokenValue();
            if (FORBIDDEN_NODE_BUILTINS.has(spec)) {
                nodeRequires.push(spec);
            }
        }

        prevPrevText = prevText;
        prevText = text;
        prevToken = token;
        token = scanner.scan();
    }

    return { lookbehinds, nodeRequires };
}

/**
 * Build the self-contained iOS WKWebView stub harness JavaScript string used in
 * both Node `vm` and macOS `jsc`.
 * @returns {string} JavaScript harness code defining `globalThis.__createSandboxEnv()`.
 */
function buildBrowserHarnessSource() {
    return `
(function () {
    function makeElement(tag) {
        var el = {
            tagName: (tag || 'DIV').toUpperCase(),
            nodeType: 1,
            style: {
                setProperty: function () {},
                removeProperty: function () {},
                cssText: '',
            },
            classList: {
                add: function () {},
                remove: function () {},
                contains: function () { return false; },
                toggle: function () {},
            },
            children: [],
            childNodes: [],
            parentNode: null,
            attributes: {},
            setAttribute: function (k, v) { this.attributes[k] = String(v); },
            getAttribute: function (k) { return this.attributes[k] || null; },
            removeAttribute: function (k) { delete this.attributes[k]; },
            hasAttribute: function (k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); },
            appendChild: function (child) {
                if (child) {
                    child.parentNode = this;
                    this.children.push(child);
                    this.childNodes.push(child);
                }
                return child;
            },
            insertBefore: function (child) { return this.appendChild(child); },
            removeChild: function (child) { return child; },
            remove: function () {},
            cloneNode: function () { return makeElement(tag); },
            addEventListener: function () {},
            removeEventListener: function () {},
            dispatchEvent: function () { return true; },
            querySelector: function () { return null; },
            querySelectorAll: function () { return []; },
            getElementsByTagName: function () { return []; },
            getBoundingClientRect: function () {
                return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
            },
            getContext: function () {
                return {
                    scale: function () {},
                    fillRect: function () {},
                    fillText: function () {},
                    measureText: function () { return { width: 0 }; },
                };
            },
            toDataURL: function () { return 'data:image/png;base64,'; },
            addClass: function () {},
            removeClass: function () {},
            empty: function () {},
            setText: function () {},
            createEl: function (t) { return makeElement(t); },
            createDiv: function () { return makeElement('div'); },
            createSpan: function () { return makeElement('span'); },
        };
        return el;
    }

    var head = makeElement('head');
    var body = makeElement('body');
    var docEl = makeElement('html');
    docEl.appendChild(head);
    docEl.appendChild(body);

    var doc = {
        nodeType: 9,
        documentElement: docEl,
        head: head,
        body: body,
        createElement: makeElement,
        createElementNS: function (_ns, tag) { return makeElement(tag); },
        createTextNode: function (t) { return { nodeType: 3, textContent: String(t) }; },
        createDocumentFragment: function () { return makeElement('fragment'); },
        createComment: function (t) { return { nodeType: 8, textContent: String(t) }; },
        getElementById: function () { return null; },
        getElementsByTagName: function (tag) {
            if (tag === 'head') return [head];
            if (tag === 'body') return [body];
            return [];
        },
        querySelector: function () { return null; },
        querySelectorAll: function () { return []; },
        addEventListener: function () {},
        removeEventListener: function () {},
        implementation: {
            createHTMLDocument: function () { return doc; },
        },
    };

    var nav = {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        platform: 'iPhone',
        maxTouchPoints: 5,
        vendor: 'Apple Computer, Inc.',
        language: 'en-US',
    };

    var win = globalThis;
    win.window = win;
    win.self = win;
    win.document = doc;
    win.navigator = nav;
    win.location = { href: 'capacitor://localhost/', protocol: 'capacitor:', hostname: 'localhost' };
    win.screen = { width: 390, height: 844 };
    win.devicePixelRatio = 3;
    win.innerWidth = 390;
    win.innerHeight = 844;
    win.addEventListener = function () {};
    win.removeEventListener = function () {};
    win.matchMedia = function () {
        return { matches: false, addEventListener: function () {}, removeEventListener: function () {}, addListener: function () {}, removeListener: function () {} };
    };
    win.requestAnimationFrame = function (cb) { return setTimeout(cb, 16); };
    win.cancelAnimationFrame = function (id) { clearTimeout(id); };
    win.getComputedStyle = function () { return { getPropertyValue: function () { return ''; } }; };
    if (typeof win.performance === 'undefined') {
        win.performance = { now: function () { return Date.now(); } };
    }
    if (typeof win.setTimeout === 'undefined') {
        win.setTimeout = function () { return 0; };
        win.clearTimeout = function () {};
        win.setInterval = function () { return 0; };
        win.clearInterval = function () {};
    }
    win.Node = function Node() {};
    win.Node.prototype = { firstChild: null, nextSibling: null, lastChild: null, parentNode: null, childNodes: [] };
    win.CharacterData = function CharacterData() {};
    win.CharacterData.prototype = Object.create(win.Node.prototype);
    win.Text = function Text() {};
    win.Text.prototype = Object.create(win.CharacterData.prototype);
    win.Comment = function Comment() {};
    win.Comment.prototype = Object.create(win.CharacterData.prototype);
    win.Document = function Document() {};
    win.Document.prototype = Object.create(win.Node.prototype);
    win.DocumentType = function DocumentType() {};
    win.DocumentType.prototype = Object.create(win.Node.prototype);
    win.DocumentFragment = function DocumentFragment() {};
    win.DocumentFragment.prototype = Object.create(win.Node.prototype);
    win.ShadowRoot = function ShadowRoot() {};
    win.ShadowRoot.prototype = Object.create(win.DocumentFragment.prototype);
    win.Attr = function Attr() {};
    win.Attr.prototype = Object.create(win.Node.prototype);
    win.Element = function Element() {};
    win.Element.prototype = Object.create(win.Node.prototype);
    win.HTMLElement = function HTMLElement() {};
    win.HTMLElement.prototype = Object.create(win.Element.prototype);
    win.HTMLTemplateElement = function HTMLTemplateElement() {};
    win.HTMLTemplateElement.prototype = Object.create(win.HTMLElement.prototype);
    win.HTMLCanvasElement = function HTMLCanvasElement() {};
    win.HTMLCanvasElement.prototype = Object.create(win.HTMLElement.prototype);
    win.HTMLInputElement = function HTMLInputElement() {};
    win.HTMLInputElement.prototype = Object.create(win.HTMLElement.prototype);
    win.HTMLImageElement = function HTMLImageElement() {};
    win.HTMLImageElement.prototype = Object.create(win.HTMLElement.prototype);
    win.SVGElement = function SVGElement() {};
    win.SVGElement.prototype = Object.create(win.Element.prototype);
    win.Window = function Window() {};
    win.NodeList = function NodeList() {};
    win.DOMTokenList = function DOMTokenList() {};
    win.CSS = { supports: function () { return false; }, escape: function (s) { return String(s); } };
    win.Event = function Event(type) { this.type = type; };
    win.CustomEvent = function CustomEvent(type, opts) { this.type = type; this.detail = opts && opts.detail; };
    win.MouseEvent = function MouseEvent(type) { this.type = type; };
    win.MutationObserver = function MutationObserver() { this.observe = function () {}; this.disconnect = function () {}; };
    win.ResizeObserver = function ResizeObserver() { this.observe = function () {}; this.disconnect = function () {}; };
    win.DOMParser = function DOMParser() { this.parseFromString = function () { return doc; }; };
    win.CSSStyleSheet = function CSSStyleSheet() {};
    win.Image = function Image() {};
    win.CanvasRenderingContext2D = function CanvasRenderingContext2D() {};

    function BaseClass() {}
    var obsidianStub = {
        Plugin: BaseClass,
        ItemView: BaseClass,
        BasesView: BaseClass,
        Modal: BaseClass,
        SuggestModal: BaseClass,
        FuzzySuggestModal: BaseClass,
        EditorSuggest: BaseClass,
        AbstractInputSuggest: BaseClass,
        PopoverSuggest: BaseClass,
        PluginSettingTab: BaseClass,
        MarkdownRenderChild: BaseClass,
        Component: BaseClass,
        Menu: BaseClass,
        MenuItem: BaseClass,
        Notice: BaseClass,
        Setting: BaseClass,
        TFile: BaseClass,
        TFolder: BaseClass,
        TAbstractFile: BaseClass,
        MarkdownView: BaseClass,
        WorkspaceLeaf: BaseClass,
        Platform: { isMobile: true, isIosApp: true, isDesktopApp: false },
        MarkdownRenderer: { render: function () {} },
        setIcon: function () {},
        getIcon: function () { return makeElement('svg'); },
        getAllTags: function () { return []; },
        normalizePath: function (p) { return p; },
        requestUrl: function () { return Promise.resolve({ text: '', json: {} }); },
        debounce: function (fn) { return fn; },
        addIcon: function () {},
    };
    var cmViewStub = {
        ViewPlugin: { fromClass: function () { return {}; } },
        Decoration: { mark: function () { return {}; }, replace: function () { return {}; }, widget: function () { return {}; }, set: function () { return {}; } },
        WidgetType: BaseClass,
        EditorView: { domEventHandlers: function () { return {}; } },
    };
    var cmStateStub = {
        RangeSetBuilder: BaseClass,
        StateField: { define: function () { return {}; } },
        StateEffect: { define: function () { return {}; } },
    };

    var allowed = {
        obsidian: obsidianStub,
        '@codemirror/view': cmViewStub,
        '@codemirror/state': cmStateStub,
        codemirror: {},
    };

    win.require = function (id) {
        if (Object.prototype.hasOwnProperty.call(allowed, id)) {
            return allowed[id];
        }
        throw new Error('Disallowed require() in iOS sandbox: ' + id);
    };
    win.module = { exports: {} };
    win.exports = win.module.exports;
})();
`;
}

/**
 * Evaluate `dist/main.js` inside a zero-Node-global `vm.Context`.
 * @param {string} bundleSource Built bundle source text.
 */
function runNodeVmSandbox(bundleSource) {
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        AbortController,
        Blob,
        atob,
        btoa,
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(buildBrowserHarnessSource(), context, {
        filename: 'ios-harness.js',
    });
    vm.runInContext(bundleSource, context, { filename: 'dist/main.js' });

    const exported = context.module?.exports;
    if (typeof exported !== 'function') {
        throw new Error(
            `Expected default export to be a constructor function in VM sandbox, got ${typeof exported}`,
        );
    }
    if (
        typeof exported.prototype?.onload !== 'function' ||
        typeof exported.prototype?.onunload !== 'function'
    ) {
        throw new Error(
            'Exported MapViewPlugin class is missing onload/onunload on prototype in VM sandbox',
        );
    }
}

/**
 * When running on macOS with JavaScriptCore (`jsc`) available, execute the bundle
 * inside Apple's actual Safari/WebKit JS engine as an extra iOS fidelity check.
 * @param {string} bundleSource Built bundle source text.
 * @returns {boolean} `true` if `jsc` ran and succeeded, `false` if `jsc` is unavailable.
 */
function runJscSandboxIfAvailable(bundleSource) {
    if (!fs.existsSync(JSC_BIN)) {
        return false;
    }
    const tmpFile = path.join(
        os.tmpdir(),
        `mv-ios-jsc-check-${process.pid}.js`,
    );
    const verifyFooter = `
if (typeof module.exports !== 'function') {
    throw new Error('JSC: expected default export function, got ' + typeof module.exports);
}
if (typeof module.exports.prototype.onload !== 'function' || typeof module.exports.prototype.onunload !== 'function') {
    throw new Error('JSC: MapViewPlugin missing onload/onunload');
}
print('JSC_OK:' + module.exports.name);
`;
    try {
        fs.writeFileSync(
            tmpFile,
            `${buildBrowserHarnessSource()}\n${bundleSource}\n${verifyFooter}`,
            'utf8',
        );
        const out = execFileSync(JSC_BIN, [tmpFile], {
            encoding: 'utf8',
            timeout: 15000,
        });
        if (!out.includes('JSC_OK:')) {
            throw new Error(`Unexpected JSC output: ${out}`);
        }
        return true;
    } finally {
        if (fs.existsSync(tmpFile)) {
            fs.unlinkSync(tmpFile);
        }
    }
}

function main() {
    if (!fs.existsSync(BUNDLE_PATH)) {
        console.error(
            `iOS check failed: ${BUNDLE_PATH} does not exist. Run "npm run build" first.`,
        );
        process.exit(1);
    }

    const errors = [...checkManifest()];
    const bundleSource = fs.readFileSync(BUNDLE_PATH, 'utf8');
    const sizeBytes = Buffer.byteLength(bundleSource, 'utf8');
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);

    const { lookbehinds, nodeRequires } = scanBundleTokens(bundleSource);
    if (lookbehinds.length > 0) {
        errors.push(
            `Found ${lookbehinds.length} regex lookbehind(s) incompatible with iOS < 16.4: ${lookbehinds.slice(0, 5).join(', ')}`,
        );
    }
    if (nodeRequires.length > 0) {
        errors.push(
            `Found forbidden Node-only require() call(s): ${[...new Set(nodeRequires)].join(', ')}`,
        );
    }

    try {
        runNodeVmSandbox(bundleSource);
    } catch (err) {
        errors.push(
            `Node VM iOS-sandbox evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }

    let jscRan = false;
    try {
        jscRan = runJscSandboxIfAvailable(bundleSource);
    } catch (err) {
        errors.push(
            `macOS JavaScriptCore (jsc) evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }

    if (errors.length > 0) {
        console.error('iOS compatibility check FAILED:');
        for (const msg of errors) {
            console.error(`  - ${msg}`);
        }
        process.exit(1);
    }

    console.log(
        `iOS compatibility check PASSED (dist/main.js: ${sizeMb} MB / ${sizeBytes} bytes, 0 lookbehinds, 0 Node requires, externals=[${[...ALLOWED_EXTERNALS].join(', ')}], vm=ok, jsc=${jscRan ? 'ok' : 'skipped'})`,
    );
}

main();
