import {
  App,
  editorLivePreviewField,
  loadMermaid,
  MarkdownPostProcessorContext,
  MarkdownView,
  Platform,
  Plugin,
  PluginSettingTab,
  requireApiVersion,
  requestUrl,
  setIcon,
  Setting,
  type SettingDefinitionItem,
} from "obsidian";
import {
  render as renderPeleSvg,
  supports as peleSupports,
  type RenderOptions,
} from "pele";
import { EditorState, RangeSetBuilder, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { copyPng, copySource, copySvg, visibleSvg } from "./copy";

import {
  DIAGRAM_VIEW_TYPE,
  DiagramView,
  isDiagramMode,
  isDiagramRenderer,
  sizeToViewBox,
  type DiagramMode,
  type DiagramRenderer,
  type DiagramViewState,
} from "./diagram-view";
import {
  DEFAULT_MERMAID_VERSION,
  importMermaidModule,
  isRemoteMermaidUrl,
  normalizeMermaidVersion,
  resolveMermaidModuleUrl,
  validateMermaidModuleInput,
  type LoadedMermaid,
} from "./mermaid-custom";
import {
  BORDER_LABELS,
  DEFAULT_BORDER_COLOR,
  DEFAULT_BORDER_STYLE,
  isBorderStyle,
  type BorderStyle,
} from "./borders";
import {
  BACKGROUND_LABELS,
  DEFAULT_BACKGROUND_COLOR,
  DEFAULT_BACKGROUND_STYLE,
  isBackgroundStyle,
  normalizeHexColor,
  type BackgroundStyle,
} from "./background";
import {
  attachDragScroll,
  cycleZoom,
  INLINE_ZOOM_LABELS,
  isInlineZoom,
  type InlineZoom,
} from "./inline-zoom";

/**
 * Priority for our code block processor. A smaller (more negative) value runs
 * earlier. Obsidian registers all post-processors in one array sorted ascending
 * by sortOrder; the native mermaid renderer is a post-processor with no sortOrder
 * (effective 0). Because the code-block wrapper synchronously replaces the
 * `<pre>` with our element *before* calling our handler, a sortOrder < 0
 * deterministically removes `code.language-mermaid` from the subtree before the
 * native post-processor (0) ever scans for it — in the first pass and in every
 * invalidation-rebuild pass. This ordering, not any post-hoc DOM mutation, is
 * what guarantees we are never double-rendered.
 */
const PROCESSOR_PRIORITY = -200;

/**
 * Pele renders synchronously and colors itself from CSS variables (see
 * styles.css), so the only render-time option needed is the link allowlist.
 * `obsidian` is added so `click A "obsidian://..."` node links work in a vault;
 * pele already drops `javascript:` and other unsafe schemes.
 */
const PELE_OPTIONS: RenderOptions = {
  linkSchemes: ["http", "https", "mailto", "tel", "obsidian"],
  imageSchemes: ["http", "https"],
};

type HostPele = Pick<typeof import("pele"), "supports" | "render">;

export type ViewMode = DiagramMode | "source";
export type RendererMode = DiagramRenderer;
export type PreferredRenderer = DiagramRenderer;

export const DEFAULT_MODE: ViewMode = "system";
const DEFAULT_PREFERRED_RENDERER: PreferredRenderer = "system";

const MODE_LABELS: Record<ViewMode, string> = {
  pele: "Pele",
  system: "System",
  mermaid: "Mermaid.js",
  all: "All",
  source: "Source",
};

const LEGACY_OPTIONS = {
  pele: "Pele (bundled)",
  system: "System (built-in Mermaid)",
  mermaid: "Mermaid.js",
};

const HOST_PELE_OPTIONS = {
  system: "System (Pele)",
  mermaid: "Mermaid.js",
};

const ELK_TYPES = new Set([
  "flowchart", "graph", "flowchart-elk", "classdiagram", "classdiagram-v2",
  "statediagram", "statediagram-v2", "erdiagram", "requirement", "requirementdiagram",
]);

// Keep the toolbar synchronous without initializing Mermaid.js until a diagram needs it.
const MERMAID_JS_TYPES = new Set([
  "graph", "flowchart", "statediagram", "statediagram-v2", "sequencediagram",
  "classdiagram", "classdiagram-v2", "erdiagram", "xychart", "xychart-beta",
  "flowchart-elk", "gantt", "pie", "info", "journey", "gitgraph", "mindmap",
  "timeline", "quadrantchart", "requirement", "requirementdiagram",
  "c4context", "c4container", "c4component", "c4dynamic", "c4deployment",
  "sankey", "sankey-beta", "packet", "packet-beta", "block", "block-beta", "kanban",
  "architecture", "architecture-beta", "radar-beta", "treemap", "treemap-beta", "venn-beta",
  "ishikawa", "ishikawa-beta", "wardley-beta", "cynefin-beta", "treeview-beta", "swimlane-beta",
  "railroad-beta", "railroad-ebnf-beta", "railroad-abnf-beta", "railroad-peg-beta", "eventmodeling",
]);

/** Persisted plugin settings. */
export interface PluginSettings {
  preferredRenderer: PreferredRenderer;
  /** Mermaid.js build fetched from the CDN: `latest`, a version, or an http(s) entry URL. */
  mermaidVersion: string;
  /** Lay out Mermaid.js flowcharts and related diagrams with ELK. */
  elkLayout: boolean;
  /** Max height of an inline diagram in px; 0 = no limit. */
  maxDiagramHeight: number;
  /** Zoom mode new blocks start in (see {@link InlineZoom}). */
  defaultZoom: InlineZoom;
  /** Border treatment around each block (see {@link BorderStyle}). */
  borderStyle: BorderStyle;
  /** Border colour as `#rrggbb`; empty uses the style's theme colour. */
  borderColor: string;
  /** Backdrop behind each block (see {@link BackgroundStyle}). */
  backgroundStyle: BackgroundStyle;
  /** Solid backdrop colour as `#rrggbb`; empty follows the theme. */
  backgroundColor: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  preferredRenderer: DEFAULT_PREFERRED_RENDERER,
  mermaidVersion: DEFAULT_MERMAID_VERSION,
  elkLayout: false,
  maxDiagramHeight: 0,
  defaultZoom: "fit",
  borderStyle: DEFAULT_BORDER_STYLE,
  borderColor: DEFAULT_BORDER_COLOR,
  backgroundStyle: DEFAULT_BACKGROUND_STYLE,
  backgroundColor: DEFAULT_BACKGROUND_COLOR,
};

export default class BetterMermaidPlugin extends Plugin {
  /**
   * Per-block view mode, remembered for the session and keyed by fence source
   * (see {@link modeKey}). Survives Live Preview widget rebuilds and Reading View
   * section re-renders triggered by unrelated edits; resets to the type default when the
   * note (and thus the plugin's in-memory map) is reopened.
   *
   * Keying by source means two blocks with byte-identical source in the same note
   * share one entry, so they toggle together — an accepted, rare trade-off (no
   * positional id is available across both render surfaces). See design D5.
   */
  private readonly modeStore = new Map<string, ViewMode>();

  /** Per-block inline zoom, remembered for the session like {@link modeStore}. */
  private readonly zoomStore = new Map<string, InlineZoom>();

  /** Blocks whose toolbar buttons are collapsed, remembered like {@link modeStore}. */
  private readonly collapsedStore = new Set<string>();

  /** Obsidian's built-in mermaid engine, loaded once via {@link loadMermaid}. */
  private mermaidInstance?: Promise<MermaidEngine>;

  private readonly usesHostPele = requireApiVersion("1.15.0");
  private hostPele?: HostPele;
  /** Mermaid.js build fetched from the CDN, cached per resolved URL and ELK flag. */
  private mermaidJs?: Promise<LoadedMermaid>;
  private mermaidJsFor?: string;
  private mermaidJsTheme?: "dark" | "default";

  /** Renderer choices for the settings dropdown. */
  get rendererOptions(): Record<string, string> {
    return { ...(this.usesHostPele ? HOST_PELE_OPTIONS : LEGACY_OPTIONS) };
  }

  private renderId = 0;

  /** Persisted settings; see {@link PluginSettings}. */
  settings: PluginSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    if (this.usesHostPele) {
      // loadMermaid exposes window.pele. A transient failure is retried by the System slot.
      await this.loadMermaidEngine().catch(() => undefined);
    }
    await this.loadSettings();
    this.addSettingTab(new BetterMermaidSettingTab(this.app, this));

    // Reading View: one processor for the `mermaid` fence language. We take over
    // EVERY mermaid block (no type-based delegation), so Obsidian's native
    // PostProcessor never auto-renders any block — this is what prevents one
    // fence producing multiple diagrams. The diagram type only decides the
    // block's default mode and which options the picker offers.
    this.registerMarkdownCodeBlockProcessor(
      "mermaid",
      (source, el, ctx) => this.handleMermaid(source, el, ctx),
      PROCESSOR_PRIORITY,
    );

    // Live Preview: a CodeMirror extension that replaces every mermaid fence with
    // the same toggleable container while the cursor is outside it.
    this.registerEditorExtension(createMermaidEditorExtension(this));

    // Pop-out viewer opened from a block's toolbar (see openDiagram).
    this.registerView(
      DIAGRAM_VIEW_TYPE,
      (leaf) =>
        new DiagramView(
          leaf,
          (slot, source, renderer) => this.renderDiagramInto(slot, source, renderer),
          (source, mode) => this.diagramState(source, mode),
        ),
    );
  }

  /**
   * Open a snapshot of a block in the pan/zoom viewer: a pop-out window on
   * desktop, a new tab on mobile (which has no pop-out windows). The pane keeps
   * only the source and mode, and renders the diagram itself.
   */
  async openDiagram(source: string, mode: DiagramMode): Promise<void> {
    const { workspace } = this.app;
    const leaf = Platform.isDesktopApp ? workspace.openPopoutLeaf() : workspace.getLeaf("tab");
    await leaf.setViewState({
      type: DIAGRAM_VIEW_TYPE,
      active: true,
      state: { source, mode },
    });
  }

  private modesFor(source: string): readonly ViewMode[] {
    const supports = this.usesHostPele ? (this.hostPele?.supports ?? isPeleSupportedType) : undefined;
    return allowedModes(source, supports);
  }

  private diagramState(source: string, mode: DiagramMode): DiagramViewState {
    const modes = this.modesFor(source);
    if (mode === "all" && modes.includes("all")) {
      return { source, mode, renderers: modes.filter(isDiagramRenderer) };
    }
    return { source, mode: pickMode(source, modes, mode === "all" ? "system" : mode) };
  }

  /** Render `source` with the chosen engine into `slot` (used by the viewer pane). */
  async renderDiagramInto(
    slot: HTMLElement,
    source: string,
    renderer: DiagramRenderer,
  ): Promise<void> {
    await this.renderersFor(source)[renderer](slot);
  }

  /**
   * Current mode for a block: the remembered mode if it is still valid for this
   * diagram type, otherwise the type's default (the preferred renderer when the
   * type offers it, then System). Clamping matters because the set of modes a
   * block offers depends on its type (see {@link allowedModes}).
   */
  getMode(source: string, allowed = this.modesFor(source)): ViewMode {
    const stored = this.modeStore.get(modeKey(source));
    return stored && allowed.includes(stored)
      ? stored
      : pickMode(source, allowed, this.settings.preferredRenderer);
  }

  /** Remember a block's chosen mode for the session. */
  setMode(source: string, mode: ViewMode): void {
    this.modeStore.set(modeKey(source), mode);
  }
  /** Current inline zoom for a block, falling back to the configured default. */
  getZoom(source: string): InlineZoom {
    return this.zoomStore.get(modeKey(source)) ?? this.settings.defaultZoom;
  }

  /** Remember a block's chosen inline zoom for the session. */
  setZoom(source: string, zoom: InlineZoom): void {
    this.zoomStore.set(modeKey(source), zoom);
  }

  /** Whether this block's toolbar buttons are collapsed. */
  getButtonsHidden(source: string): boolean {
    return this.collapsedStore.has(modeKey(source));
  }

  /** Remember a block's collapsed toolbar for the session. */
  setButtonsHidden(source: string, hidden: boolean): void {
    if (hidden) this.collapsedStore.add(modeKey(source));
    else this.collapsedStore.delete(modeKey(source));
  }

  /** Read persisted settings, falling back to defaults for unknown values. */
  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as Partial<PluginSettings> | null;
    const legacyModuleUrl = (stored as { mermaidModuleUrl?: unknown } | null)?.mermaidModuleUrl;
    const storedVersion =
      typeof stored?.mermaidVersion === "string" ? stored.mermaidVersion : legacyModuleUrl;
    this.settings = {
      ...DEFAULT_SETTINGS,
      mermaidVersion: normalizeMermaidVersion(storedVersion),
    };
    const preferred = (stored as { preferredRenderer?: unknown } | null)?.preferredRenderer;
    if (isDiagramRenderer(preferred) && preferred in this.rendererOptions) {
      this.settings.preferredRenderer = preferred;
    } else if (preferred === "pele") {
      this.settings.preferredRenderer = "system";
    } else if (preferred === "elk" || preferred === "custom") {
      this.settings.preferredRenderer = "mermaid";
    }
    if (typeof stored?.elkLayout === "boolean") this.settings.elkLayout = stored.elkLayout;
    const maxHeight = stored?.maxDiagramHeight;
    if (typeof maxHeight === "number" && Number.isFinite(maxHeight) && maxHeight >= 0) {
      this.settings.maxDiagramHeight = Math.round(maxHeight);
    }
    if (isInlineZoom(stored?.defaultZoom)) this.settings.defaultZoom = stored.defaultZoom;
    if (isBorderStyle(stored?.borderStyle)) this.settings.borderStyle = stored.borderStyle;
    const borderColor = normalizeHexColor(stored?.borderColor);
    if (borderColor !== null) this.settings.borderColor = borderColor;
    if (isBackgroundStyle(stored?.backgroundStyle)) {
      this.settings.backgroundStyle = stored.backgroundStyle;
    }
    const backgroundColor = normalizeHexColor(stored?.backgroundColor);
    if (backgroundColor !== null) this.settings.backgroundColor = backgroundColor;
  }
  /**
   * Persist settings and repaint what can be repainted in place.
   *
   * `rerender` re-mounts open views; only a renderer-level change needs that.
   * `resetMode`/`resetZoom` forget per-block overrides when their default
   * changed — a colour tweak must leave those choices alone.
   */
  async saveSettings(
    options: { rerender?: boolean; resetMode?: boolean; resetZoom?: boolean } = {},
  ): Promise<void> {
    await this.saveData(this.settings);
    if (options.resetMode) this.modeStore.clear();
    if (options.resetZoom) this.zoomStore.clear();
    this.applyHeightCap();
    this.applyBorder();
    this.applyBackground();
    if (options.rerender) this.refreshViews();
  }

  /** Forget the loaded build so the next render picks up a changed version or ELK setting. */
  mermaidModuleChanged(): void {
    this.mermaidJs = undefined;
    this.mermaidJsFor = undefined;
    this.mermaidJsTheme = undefined;
  }

  /**
   * Re-mount every open markdown view. Reading View needs an explicit
   * `previewMode.rerender`; Live Preview rebuilds its decorations because
   * `updateOptions` reconfigures the CodeMirror extensions we registered.
   */
  private refreshViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as MarkdownView;
      if (view.getMode() === "preview") view.previewMode.rerender(true);
    }
    this.app.workspace.updateOptions();
  }

  /**
   * Push the current height cap into already-mounted blocks. A Live Preview
   * widget only reads the setting at mount time, so without this, changing the
   * cap would not apply until the block is rebuilt.
   */
  private applyHeightCap(): void {
    const cap = this.settings.maxDiagramHeight;
    const blocks = this.app.workspace.containerEl.querySelectorAll<HTMLElement>(
      ".abm-block[data-zoom]",
    );
    for (const block of Array.from(blocks)) {
      block.style.setProperty("--abm-max-h", cap > 0 ? `${cap}px` : "none");
      block.dataset.zoomCap = cap > 0 ? "1" : "0";
    }
  }

  /**
   * Push the current border style into already-mounted blocks; both surfaces
   * keep their container, so a settings change must repaint in place.
   */
  private applyBorder(): void {
    const blocks = this.app.workspace.containerEl.querySelectorAll<HTMLElement>(".abm-block");
    for (const block of Array.from(blocks)) {
      block.dataset.border = this.settings.borderStyle;
      setColorVar(block, "--abm-border", this.settings.borderColor);
    }
  }

  /**
   * Push the backdrop into already-mounted blocks. Same reasoning as
   * {@link applyBorder}: the container survives a settings change.
   */
  private applyBackground(): void {
    const { backgroundStyle, backgroundColor } = this.settings;
    const blocks = this.app.workspace.containerEl.querySelectorAll<HTMLElement>(".abm-block");
    for (const block of Array.from(blocks)) {
      block.dataset.bg = backgroundStyle;
      setColorVar(block, "--abm-bg", backgroundColor);
    }
  }

  /**
   * Reading View entry point for a `mermaid` fence. Every block is owned: mount
   * the toggleable container. The type only selects the default mode and picker options.
   *
   * No re-entry guard is needed: neither renderer goes through Obsidian's markdown
   * pipeline, so this handler is never re-invoked recursively.
   */
  private async handleMermaid(
    source: string,
    el: HTMLElement,
    _ctx: MarkdownPostProcessorContext,
  ): Promise<void> {
    await this.mountBlock(el, source).ready;
  }

  private mountBlock(host: HTMLElement, source: string) {
    const modes = this.modesFor(source);
    return mountMermaidBlock({
      host,
      source,
      modes,
      systemLabel: this.usesHostPele ? HOST_PELE_OPTIONS.system : MODE_LABELS.system,
      getMode: () => this.getMode(source, modes),
      setMode: (mode) => this.setMode(source, mode),
      renderers: this.renderersFor(source),
      openDiagram: (mode) => void this.openDiagram(source, mode),
      zoom: {
        get: () => this.getZoom(source),
        set: (zoom) => this.setZoom(source, zoom),
        maxHeight: this.settings.maxDiagramHeight,
      },
      border: { style: this.settings.borderStyle, color: this.settings.borderColor },
      background: {
        style: this.settings.backgroundStyle,
        color: this.settings.backgroundColor,
      },
      buttons: {
        get: () => this.getButtonsHidden(source),
        set: (hidden) => this.setButtonsHidden(source, hidden),
      },
    });
  }

  /** Renderer callbacks for the modes a block can offer. */
  private renderersFor(
    source: string,
  ): Record<RendererMode, (slot: HTMLElement) => void | Promise<void>> {
    return {
      pele: (slot) => this.renderPeleInto(slot, source),
      system: (slot) => this.renderSystemInto(slot, source),
      mermaid: (slot) => this.renderMermaidJsInto(slot, source),
    };
  }

  /** Render a single fence into a Live Preview widget host. */
  renderWidget(source: string): HTMLElement {
    // CodeMirror hands toDOM() no parent and inserts the return value itself,
    // so the host must be created DETACHED. The ambient global createDiv()
    // (enhance.js: window.createDiv → createEl("div") with no parent) leaves
    // the element unattached — unlike doc.createDiv(), whose parent=this
    // would throw once the document has a root element.
    const host = createDiv();
    this.mountBlock(host, source);
    return host;
  }

  /** Pele render, used by both surfaces: `render` is synchronous and DOM-free. */
  private renderPeleInto(slot: HTMLElement, source: string): void {
    try {
      const { svg } = renderPeleSvg(source, { ...PELE_OPTIONS });
      appendPele(slot, svg);
    } catch (error) {
      renderError(slot, "pele", error, source);
    }
  }

  /**
   * Load Obsidian's built-in mermaid engine once and cache the promise. If the
   * load rejects we clear the cache so a later render retries — caching a rejected
   * promise would otherwise poison every future System render for the session.
   */
  private loadMermaidEngine(): Promise<MermaidEngine> {
    if (!this.mermaidInstance) {
      this.mermaidInstance = Promise.resolve(loadMermaid()).then(
        (engine) => {
          if (this.usesHostPele) {
            const win = this.app.workspace.containerEl.ownerDocument.defaultView as
              (Window & { pele?: HostPele }) | null;
            this.hostPele = win?.pele;
          }
          return engine as MermaidEngine;
        },
        (error) => {
          this.mermaidInstance = undefined;
          throw error;
        },
      );
    }
    return this.mermaidInstance;
  }

  /**
   * Render the System view with Obsidian's own mermaid engine and inject the SVG
   * directly. Crucially this never emits a `code.language-mermaid` node, so
   * Obsidian's section-level mermaid PostProcessor has nothing to scan and cannot
   * draw a second diagram (the no-double-render invariant). On failure (e.g. a
   * syntax error) show our error box.
   */
  private async renderSystemInto(slot: HTMLElement, source: string): Promise<void> {
    try {
      const mermaid = await this.loadMermaidEngine();
      if (this.hostPele) {
        appendPele(slot, this.hostPele.render(source, PELE_OPTIONS).svg);
        return;
      }
      const id = `abm-sys-${this.renderId++}`;
      const result = await mermaid.render(id, source);
      const svg = typeof result === "string" ? result : result?.svg;
      if (!svg) throw new Error("mermaid.render returned no SVG");
      appendSvg(slot, svg);
    } catch (error) {
      renderError(slot, "system", error, source);
    }
  }

  /**
   * Render with the Mermaid.js build fetched from the CDN. When ELK is enabled
   * and the diagram type supports it, a trailing init directive selects the ELK
   * layout without touching the fence source.
   */
  private async renderMermaidJsInto(slot: HTMLElement, source: string): Promise<void> {
    try {
      const { engine, elk } = await this.loadMermaidJs();
      const theme = slot.ownerDocument.body.classList.contains("theme-dark") ? "dark" : "default";
      if (this.mermaidJsTheme !== theme) {
        engine.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme,
        });
        this.mermaidJsTheme = theme;
      }
      // A final per-diagram directive overrides only the layout, including during parallel All renders.
      const definition =
        elk && supportsElkLayout(source) ? source + '\n%%{init: {"layout":"elk"}}%%' : source;
      const result = await engine.render(`abm-js-${this.renderId++}`, definition);
      const svg = typeof result === "string" ? result : result?.svg;
      if (!svg) throw new Error("Mermaid.js returned no SVG");
      appendSvg(slot, svg);
    } catch (error) {
      renderError(slot, MODE_LABELS.mermaid, error, source);
    }
  }

  /**
   * Load (once per URL and ELK flag) the configured Mermaid.js build. A rejected
   * load clears the cache so a later render retries instead of replaying the failure.
   */
  private loadMermaidJs(): Promise<LoadedMermaid> {
    const moduleUrl = resolveMermaidModuleUrl(this.settings.mermaidVersion);
    if (!isRemoteMermaidUrl(moduleUrl)) {
      return Promise.reject(
        new Error(`Mermaid.js version must resolve to an http(s) URL: ${moduleUrl}`),
      );
    }
    const key = `${moduleUrl}|${this.settings.elkLayout ? "elk" : "default"}`;
    if (this.mermaidJsFor !== key) {
      this.mermaidJsFor = key;
      this.mermaidJs = undefined;
      this.mermaidJsTheme = undefined;
    }
    this.mermaidJs ??= importMermaidModule(
      moduleUrl,
      async (url) => (await requestUrl({ url })).text,
      undefined,
      { elk: this.settings.elkLayout },
    ).catch((error: unknown) => {
      this.mermaidJs = undefined;
      throw error;
    });
    return this.mermaidJs;
  }
}

/** The subset of Obsidian's built-in mermaid engine we use. */
interface MermaidEngine {
  render(id: string, source: string): Promise<{ svg?: string } | string>;
}

/**
 * Mount a toggleable mermaid block into `host`.
 *
 * Builds a mode picker from `opts.modes` above the view slots. Only the
 * reachable slots are created; the selected view renders eagerly, while other
 * views render lazily on first switch and are cached. Visibility is driven by
 * the `data-mode` attribute (see styles.css), so switching modes never
 * re-renders an already-built view.
 *
 * Returns the container plus a `ready` promise that resolves once the initial
 * render settles — Reading View awaits it so tests and downstream passes
 * observe a populated slot; Live Preview ignores it.
 */
export function mountMermaidBlock(opts: MermaidBlockOptions): {
  container: HTMLElement;
  ready: Promise<void>;
} {
  const { host, source, modes } = opts;
  // Clear any pre-existing children (e.g. the <pre><code class="language-mermaid">
  // that Obsidian injects into `el` before calling our code-block processor).
  // Leaving it would give the native mermaid PostProcessor something to scan
  // and render a second, bare diagram alongside ours.
  // Use standard DOM (not Obsidian's `.empty()`) so this works in jsdom tests too.
  while (host.firstChild) host.removeChild(host.firstChild);

  const container = host.createDiv({ cls: "abm-block" });
  const border = opts.border ?? { style: DEFAULT_BORDER_STYLE, color: DEFAULT_BORDER_COLOR };
  container.dataset.border = border.style;
  setColorVar(container, "--abm-border", border.color);
  const background = opts.background ?? {
    style: DEFAULT_BACKGROUND_STYLE,
    color: DEFAULT_BACKGROUND_COLOR,
  };
  container.dataset.bg = background.style;
  setColorVar(container, "--abm-bg", background.color);
  // Top-right corner: the show/hide toggle sits above the picker chip, so it
  // stays reachable after every other button is hidden.
  const top = container.createDiv({ cls: "abm-toolbar-top" });
  const toggleGroup = top.createDiv({ cls: "abm-toolbar-group abm-toolbar-toggle" });
  const toggle = toggleGroup.createEl("button", { cls: "abm-toolbar-buttons" });
  toggle.setAttribute("type", "button");
  toggle.addEventListener("mousedown", (event) => event.preventDefault());
  const bar = top.createDiv({ cls: "abm-toolbar abm-toolbar-group" });
  const select = bar.createEl("select", {
    cls: "dropdown abm-mode-select",
    attr: { "aria-label": "Diagram view" },
  });
  const labels: Record<string, string> = {
    ...MODE_LABELS,
    ...(opts.systemLabel ? { system: opts.systemLabel } : {}),
  };
  for (const mode of modes) {
    select.createEl("option", {
      attr: { value: mode },
      text: labels[mode] ?? mode,
    });
  }
  const secondary = container.createDiv({ cls: "abm-toolbar-secondary" });
  const copyGroup = secondary.createDiv({ cls: "abm-toolbar-group abm-toolbar-copies" });
  const windowGroup = secondary.createDiv({ cls: "abm-toolbar-group abm-toolbar-window" });
  const views = container.createDiv({ cls: "abm-views" });

  const syncScroll = new Map<RendererMode, () => void>();
  const rendererSlots = new Map(
    modes.filter(isDiagramRenderer).map((mode) => {
      const slot = views.createDiv({ cls: `abm-view abm-view-${mode}` });
      // Dragging pans oversized diagrams instead of selecting text.
      syncScroll.set(mode, attachDragScroll(slot));
      return [mode, slot] as const;
    }),
  );
  const sourceSlot = views.createDiv({ cls: "abm-view abm-view-source" });

  // Source view: NEVER carries `language-mermaid`, so a stray rebuild can never
  // let the native post-processor render it.
  const pre = sourceSlot.createEl("pre");
  pre.createEl("code", { cls: "abm-source-code", text: source });

  const rendered = new Set<RendererMode>();

  const ensureRendered = async (mode: RendererMode): Promise<void> => {
    const slot = rendererSlots.get(mode);
    if (!slot || rendered.has(mode)) return;
    rendered.add(mode);
    await opts.renderers[mode]?.(slot);
    // Content height is only known now; refresh the overflow cursor hint.
    syncScroll.get(mode)?.();
  };

  const apply = async (mode: ViewMode): Promise<void> => {
    container.dataset.mode = mode;
    select.value = mode;
    if (mode === "all") await Promise.all(Array.from(rendererSlots.keys(), ensureRendered));
    else if (mode !== "source") await ensureRendered(mode);
  };

  // Let the native picker open without moving CodeMirror's cursor into the fence.
  select.addEventListener("mousedown", (event) => event.stopPropagation());
  select.addEventListener("change", () => {
    const mode = modes[select.selectedIndex];
    if (mode) {
      opts.setMode(mode);
      void apply(mode);
    }
  });

  // Inline zoom: cycle Fit → Contain. The styles.css rules read it from
  // `data-zoom`; `--abm-max-h` caps the visible height (0 = no cap). The cap is
  // opt-in: without one the slot must not become a scroll container, or labels
  // painted outside the SVG viewBox get clipped.
  if (opts.zoom) {
    const zoom = opts.zoom;
    const applyCap = (maxHeight: number): void => {
      container.style.setProperty("--abm-max-h", maxHeight > 0 ? `${maxHeight}px` : "none");
      container.dataset.zoomCap = maxHeight > 0 ? "1" : "0";
    };
    applyCap(zoom.maxHeight);
    const button = bar.createEl("button", { cls: "abm-toolbar-zoom" });
    button.setAttribute("type", "button");
    const show = (current: InlineZoom): void => {
      button.textContent = INLINE_ZOOM_LABELS[current];
      button.setAttribute(
        "aria-label",
        `Diagram zoom: ${INLINE_ZOOM_LABELS[current]} (click to change)`,
      );
      container.dataset.zoom = current;
    };
    show(zoom.get());
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const next = cycleZoom(zoom.get());
      zoom.set(next);
      show(next);
    });
  }

  if (opts.copy !== false) {
    addCopyButton(copyGroup, "code", "Copy source", () => copySource(source));
    addCopyButton(copyGroup, "shapes", "Copy as SVG", async () => {
      const svg = visibleSvg(container);
      if (!svg) throw new Error("Switch to a rendered view first");
      await copySvg(svg);
    });
    addCopyButton(copyGroup, "image", "Copy as PNG", async () => {
      const svg = visibleSvg(container);
      if (!svg) throw new Error("Switch to a rendered view first");
      await copyPng(svg);
    });
  }

  if (opts.openDiagram) {
    const openDiagram = opts.openDiagram;
    const button = windowGroup.createEl("button", { cls: "abm-toolbar-open" });
    button.setAttribute("type", "button");
    button.setAttribute("aria-label", "Open in new window");
    setIcon(button, "maximize-2");
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const mode = container.dataset.mode;
      if (isDiagramMode(mode)) openDiagram(mode);
    });
  }
  // The toggle hides every other button; it stays up so they can come back.
  const applyHidden = (hidden: boolean): void => {
    container.dataset.buttons = hidden ? "hidden" : "shown";
    const label = hidden ? "Show toolbar buttons" : "Hide toolbar buttons";
    setIcon(toggle, hidden ? "eye" : "eye-off");
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  };
  applyHidden(opts.buttons?.get() ?? false);
  toggle.addEventListener("click", () => {
    const hidden = container.dataset.buttons !== "hidden";
    applyHidden(hidden);
    opts.buttons?.set(hidden);
  });

  attachToolbarReveal(container);

  return { container, ready: apply(opts.getMode()) };
}

/** How long the toolbar stays up after the last pointer movement, in ms. */
export const TOOLBAR_IDLE_MS = 700;

/**
 * Reveal the toolbar while the pointer moves over the block and fade it once
 * the pointer rests, so a diagram is not permanently framed by controls. CSS
 * keeps it visible for `:focus-within`, which covers keyboard use.
 */
function attachToolbarReveal(container: HTMLElement): void {
  let timer: number | undefined;
  const stop = (): void => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
  };
  const hide = (): void => {
    stop();
    delete container.dataset.toolbar;
  };
  const show = (): void => {
    container.dataset.toolbar = "shown";
    stop();
    timer = window.setTimeout(hide, TOOLBAR_IDLE_MS);
  };
  container.addEventListener("pointermove", show);
  container.addEventListener("pointerdown", show);
  container.addEventListener("pointerleave", hide);
  // Keyboard focus keeps the CSS rule in charge; drop the idle timer so it
  // cannot hide the toolbar under a focused control.
  container.addEventListener("focusin", stop);
}

/** Options for {@link mountMermaidBlock}. */
export interface MermaidBlockOptions {
  /** Element to render the block into. */
  host: HTMLElement;
  /** The mermaid fence source (declaration + body). */
  source: string;
  systemLabel?: string;
  /** Toolbar and slot display order. */
  modes: readonly ViewMode[];
  /** Read the block's current mode. */
  getMode: () => ViewMode;
  /** Persist the block's chosen mode. */
  setMode: (mode: ViewMode) => void;
  renderers: Partial<Record<RendererMode, (slot: HTMLElement) => void | Promise<void>>>;
  /** Open the shown view in the pop-out viewer. When omitted, no button is shown. */
  openDiagram?: (mode: DiagramMode) => void;
  /** Inline sizing: mode + height cap. Omitted → no zoom button, no cap. */
  zoom?: {
    get: () => InlineZoom;
    set: (zoom: InlineZoom) => void;
    /** Height cap in px; 0 = unlimited. */
    maxHeight: number;
  };
  /** Border treatment around the block; omitted → {@link DEFAULT_BORDER_STYLE}. */
  border?: { style: BorderStyle; color: string };
  /** Backdrop behind the block; omitted → no backdrop, theme colour. */
  background?: { style: BackgroundStyle; color: string };
  /** Copy buttons for source/SVG/PNG; omitted → shown, `false` hides them. */
  copy?: boolean;
  /** Collapsed-toolbar state; omitted → expanded, and the toggle stays local. */
  buttons?: { get: () => boolean; set: (hidden: boolean) => void };
}

/**
 * Toolbar copy button. Success and failure show on the button for a moment —
 * a tick or a warning — instead of a notice that outlives the click.
 */
function addCopyButton(
  bar: HTMLElement,
  icon: string,
  label: string,
  run: () => Promise<void>,
): void {
  const button = bar.createEl("button", { cls: "abm-toolbar-copy" });
  button.setAttribute("type", "button");
  button.setAttribute("aria-label", label);
  button.title = label;
  setIcon(button, icon);
  const show = (state: "done" | "error" | null): void => {
    if (state === null) {
      delete button.dataset.state;
      setIcon(button, icon);
      return;
    }
    button.dataset.state = state;
    setIcon(button, state === "done" ? "check" : "alert-triangle");
  };
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    void run().then(
      () => {
        show("done");
        window.setTimeout(() => show(null), 1200);
      },
      (error: unknown) => {
        console.error(`[Awesome Mermaid] ${label} failed`, error);
        show("error");
        window.setTimeout(() => show(null), 1600);
      },
    );
  });
}

/**
 * Set (or clear) a colour custom property. Empty means "let the theme decide",
 * so the property is removed rather than set to an invalid colour.
 */
function setColorVar(el: HTMLElement, property: string, color: string): void {
  if (color) el.style.setProperty(property, color);
  else el.style.removeProperty(property);
}

/** A theme CSS variable as `#rrggbb`, or null when the theme has no usable value. */
function themeHexColor(name: string): string | null {
  const value = getComputedStyle(document.body).getPropertyValue(name).trim();
  return normalizeHexColor(value);
}


/**
 * Whether pele can draw this fence. Its own detection throws on nothing, but we
 * still guard: a renderer probe must never break mounting.
 */
export function isPeleSupportedType(source: string): boolean {
  try {
    return peleSupports(source);
  } catch {
    return false;
  }
}

/**
 * The mode a block starts in: the preferred renderer when it can draw this type,
 * otherwise System when available, then another supported renderer.
 */
export function defaultModeFor(
  sourceOrModes: string | readonly ViewMode[],
  preferred: PreferredRenderer = DEFAULT_PREFERRED_RENDERER,
): DiagramRenderer {
  const modes = typeof sourceOrModes === "string" ? allowedModes(sourceOrModes) : sourceOrModes;
  if (modes.includes(preferred)) return preferred;
  if (modes.includes("system")) return "system";
  return modes.find(isDiagramRenderer) ?? "system";
}

/**
 * Whether the fence's diagram type uses Mermaid's ELK layout.
 */
export function supportsElkLayout(source: string): boolean {
  const type = extractDiagramType(source);
  const keyword = type?.split(/[:;]/, 1)[0];
  return keyword !== undefined && ELK_TYPES.has(keyword);
}

export function allowedModes(
  source: string,
  hostSupports?: (source: string) => boolean,
): readonly ViewMode[] {
  const modes: ViewMode[] = [];
  const keyword = extractDiagramType(source)?.split(/[:;]/, 1)[0];
  if (hostSupports) {
    if (hostSupports(source)) modes.push("system");
  } else {
    if (isPeleSupportedType(source)) modes.push("pele");
    modes.push("system");
  }
  if (keyword && MERMAID_JS_TYPES.has(keyword)) modes.push("mermaid");
  // Keep the host's error message accessible for unrecognized source.
  if (modes.length === 0) modes.push("system");
  if (modes.length >= 2) modes.push("all");
  modes.push("source");
  return modes;
}

/** Key under which a block's mode is remembered: the trimmed fence source. */
export function modeKey(source: string): string {
  return source.trim();
}

/**
 * Whether the fence asks Mermaid for `layout: grid` — explicit `row`/`column`
 * cells, declared in frontmatter or an `%%{init}%%` directive.
 *
 * Pele (Mermaid 12.1, before grid) cannot honour those cells, so such a block
 * defaults to Mermaid.js when that renderer is offered.
 */
export function requiresGridLayout(source: string): boolean {
  const frontmatter = /^\s*---\n([\s\S]*?)\n---/.exec(source)?.[1];
  if (frontmatter && /^\s*layout:\s*["']?grid\b/m.test(frontmatter)) return true;
  return /["']layout["']?\s*:\s*["']grid["']/.test(source);
}

/** The mode a block renders in, from the modes it offers and a preference. */
export function pickMode(
  source: string,
  modes: readonly ViewMode[],
  preferred: PreferredRenderer,
): DiagramRenderer {
  if (requiresGridLayout(source) && modes.includes("mermaid")) return "mermaid";
  if (modes.includes(preferred)) return preferred;
  return defaultModeFor(modes, preferred);
}

/** Render an SVG string into a freshly-created `.abm-pele` container in `slot`. */
export function appendPele(slot: HTMLElement, svg: string): void {
  appendRendered(slot, svg, "abm-pele");
}

function appendRendered(slot: HTMLElement, svg: string, rendererClass: string): void {
  const container = slot.createDiv({ cls: `abm-container ${rendererClass}` });
  appendSvg(container, svg);
}

/**
 * Extract the diagram-type keyword from a mermaid code block.
 *
 * Skips YAML frontmatter (`---` … `---`), directive lines (`%%{...}%%` / `%%`),
 * and blank lines, then returns the lowercased first whitespace-delimited token
 * of the first meaningful line (e.g. "flowchart TD" -> "flowchart",
 * "stateDiagram-v2" -> "statediagram-v2"). Returns null if nothing is found.
 */
export function extractDiagramType(source: string): string | null {
  return diagramBody(source).match(/^\S+/)?.[0].toLowerCase() ?? null;
}

function diagramBody(source: string): string {
  let offset = 0;
  let inFrontmatter = false;
  for (const rawLine of source.split("\n")) {
    const line = rawLine.trim();
    if (line === "---") inFrontmatter = !inFrontmatter;
    else if (!inFrontmatter && line && !line.startsWith("%%")) return source.slice(offset).trimStart();
    offset += rawLine.length + 1;
  }
  return "";
}

/**
 * Parse an SVG string and append it to `host` as a real DOM node.
 *
 * Prefers a strict `image/svg+xml` parse (DOMParser + importNode, rather than
 * `innerHTML = svg`) to avoid the HTML parser's quirks with SVG/namespaced
 * markup and to keep the node bound to the host's owner document — which
 * matters inside Obsidian's editor surfaces where the host may live in a
 * detached or foreign document context.
 *
 * Mermaid 11 labels routinely contain HTML-ish fragments (`<br>` without the
 * XML self-closing slash, `<p>` wrappers inside `<foreignObject>`), which are
 * illegal in XML but exactly what Obsidian's own renderer tolerates via
 * innerHTML. When the strict parse fails, fall back to the HTML parser and
 * pull out the `<svg>` element it recovers — so valid diagrams whose labels
 * merely use HTML line breaks still render instead of erroring.
 *
 * Throws only if neither parse yields an `<svg>` element.
 */
export function appendSvg(host: HTMLElement, svg: string): void {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(svg, "image/svg+xml");
  let svgElement: Element | null = null;

  if (
    parsed.documentElement.nodeName.toLowerCase() === "svg" &&
    !parsed.querySelector("parsererror")
  ) {
    svgElement = parsed.documentElement;
  } else {
    // HTML parser: recovers foreignObject content the XML parser rejects.
    const recovered = parser.parseFromString(svg, "text/html").querySelector("svg");
    if (recovered) svgElement = recovered;
  }

  if (!svgElement) {
    throw new Error("Mermaid renderer returned invalid SVG");
  }

  // Mermaid pins its size into the root style (`max-width: 696px`) and Pele
  // pins `height:auto`; both beat the stylesheet, so the inline zoom modes could
  // never resize the diagram. Normalise to the viewBox size and let styles.css
  // own the sizing from there.
  if (svgElement.nodeName.toLowerCase() === "svg") sizeToViewBox(svgElement as SVGSVGElement);
  // Every view slot must end up with the same `.abm-container` wrapper: the
  // zoom rules in styles.css are scoped to it, so a bare `<svg>` in the slot
  // (the Mermaid.js and ELK paths) could not be resized.
  const container = host.classList.contains("abm-container")
    ? host
    : host.createDiv({ cls: "abm-container" });
  const doc = container.ownerDocument ?? activeDocument;
  container.appendChild(doc.importNode(svgElement, true));
}

/** Render an error box with the engine name, the error message, and the raw source. */
export function renderError(
  el: HTMLElement,
  engine: string,
  error: unknown,
  source: string,
): void {
  const message = error instanceof Error ? error.message : String(error);

  const box = el.createDiv({ cls: "abm-error" });
  box.createDiv({
    cls: "abm-error-title",
    text: `Awesome Mermaid — ${engine} failed to render this diagram`,
  });
  box.createDiv({ cls: "abm-error-message", text: message });

  const pre = box.createEl("pre");
  pre.createEl("code", { text: source });
}

/** A located mermaid fenced code block within the editor document. */
export interface MermaidFence {
  /** Document offset of the opening fence line. */
  from: number;
  /** Document offset just past the closing fence line. */
  to: number;
  /** The mermaid source between the fences (declaration + body). */
  source: string;
}

/**
 * Scan raw document text for fenced ```mermaid code blocks.
 *
 * Recognises both backtick and tilde fences and requires the closing fence to
 * use the same marker character as the opener. Returns one entry per block with
 * its document range and inner source, in document order.
 */
export function findMermaidFences(docText: string): MermaidFence[] {
  const fences: MermaidFence[] = [];
  // Leading indentation is spaces/tabs only — `\s*` would greedily swallow the
  // preceding newline and push `from` onto the wrong line.
  const fencePattern = /^([ \t]*)(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]+)?[^\n\r]*$/gm;
  let opening: { from: number; marker: string } | null = null;
  let match: RegExpExecArray | null;

  while ((match = fencePattern.exec(docText)) != null) {
    const marker = match[2] ?? "";
    const language = (match[3] ?? "").toLowerCase();
    const lineEnd = docText.indexOf("\n", match.index);
    const afterLine = lineEnd === -1 ? docText.length : lineEnd + 1;

    if (!opening) {
      if (language === "mermaid") {
        opening = { from: match.index, marker: marker[0] ?? "`" };
      }
      continue;
    }

    // A closing fence must use the same marker character as its opener.
    if ((marker[0] ?? "`") !== opening.marker) continue;

    const sourceStart = docText.indexOf("\n", opening.from);
    const source =
      sourceStart === -1
        ? ""
        : docText.slice(sourceStart + 1, match.index).replace(/\n$/, "");

    fences.push({ from: opening.from, to: afterLine, source });
    opening = null;
  }

  return fences;
}

/** Whether any selection range overlaps the [from, to] document span. */
export function selectionIntersects(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

/** WidgetType that renders a mermaid fence inside the Live Preview editor. */
class MermaidEditorWidget extends WidgetType {
  constructor(
    private readonly plugin: BetterMermaidPlugin,
    private readonly source: string,
  ) {
    super();
  }

  eq(other: MermaidEditorWidget): boolean {
    return this.source === other.source;
  }

  toDOM(): HTMLElement {
    return this.plugin.renderWidget(this.source);
  }

  ignoreEvent(event: Event): boolean {
    // Toolbar clicks are handled entirely by the widget's own listeners; letting
    // them reach CodeMirror would drop the cursor into the fence, rebuild the
    // decoration, and destroy this widget before the click fires. Everything
    // else passes through so the cursor can still be placed by clicking the
    // (hidden) fence area.
    return event.target instanceof HTMLElement &&
      event.target.closest(".abm-toolbar") != null;
  }
}

/**
 * Build the StateField that decorates every mermaid fence with a toggleable
 * widget in Live Preview. A fence is left as plain source whenever a selection
 * range intersects it, so editing the block shows the underlying code.
 */
export function createMermaidEditorExtension(
  plugin: BetterMermaidPlugin,
): StateField<DecorationSet> {
  const buildDecorations = (state: EditorState): DecorationSet => {
    // Only act in Live Preview; the legacy source mode has no widgets.
    if (!state.field(editorLivePreviewField, false)) return Decoration.none;

    const builder = new RangeSetBuilder<Decoration>();
    const docText = state.doc.toString();

    for (const fence of findMermaidFences(docText)) {
      // Take over every mermaid fence (the widget's toolbar offers the type's
      // modes); leaving any to the built-in widget would reintroduce duplicate
      // rendering.
      if (selectionIntersects(state, fence.from, fence.to)) continue;

      builder.add(
        fence.from,
        fence.from,
        Decoration.widget({
          block: true,
          side: -1,
          widget: new MermaidEditorWidget(plugin, fence.source),
        }),
      );
      builder.add(fence.from, fence.to, Decoration.replace({ block: true }));
    }

    return builder.finish();
  };

  return StateField.define<DecorationSet>({
    create: buildDecorations,
    update: (_decorations, transaction) => buildDecorations(transaction.state),
    provide: (stateField) => EditorView.decorations.from(stateField),
  });
}

/** Settings tab: picks the renderer a block starts in. */
export class BetterMermaidSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: BetterMermaidPlugin,
  ) {
    super(app, plugin);
  }

  /** Declarative definition: what Obsidian 1.13+ renders and searches. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: "Rendering",
        items: [
          {
            name: "Default renderer",
            desc: this.description,
            control: {
              type: "dropdown",
              key: "preferredRenderer",
              defaultValue: DEFAULT_PREFERRED_RENDERER,
              options: this.plugin.rendererOptions,
            },
          },
          {
            name: "Mermaid.js version",
            desc: this.mermaidVersionDescription,
            control: {
              type: "text",
              key: "mermaidVersion",
              defaultValue: DEFAULT_MERMAID_VERSION,
              placeholder: DEFAULT_MERMAID_VERSION,
              validate: (value) => validateMermaidModuleInput(value),
            },
          },
          {
            name: "ELK layout",
            desc: this.elkDescription,
            control: {
              type: "toggle",
              key: "elkLayout",
              defaultValue: false,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Sizing",
        items: [
          {
            name: "Max diagram height",
            desc: this.maxHeightDescription,
            control: {
              type: "text",
              key: "maxDiagramHeight",
              defaultValue: "0",
              placeholder: "0",
            },
          },
          {
            name: "Default zoom",
            desc: this.zoomDescription,
            control: {
              type: "dropdown",
              key: "defaultZoom",
              defaultValue: "fit",
              options: INLINE_ZOOM_LABELS,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Appearance",
        items: [
          {
            name: "Border",
            desc: this.borderDescription,
            control: {
              type: "dropdown",
              key: "borderStyle",
              defaultValue: DEFAULT_BORDER_STYLE,
              options: BORDER_LABELS,
            },
          },
          {
            name: "Border colour",
            desc: this.borderColorDescription,
            // Nothing is drawn for None, so the row would change nothing.
            visible: () => this.plugin.settings.borderStyle !== "none",
            control: {
              type: "color",
              key: "borderColor",
              defaultValue: DEFAULT_BORDER_COLOR,
            },
          },
          {
            name: "Background",
            desc: this.backgroundDescription,
            control: {
              type: "dropdown",
              key: "backgroundStyle",
              defaultValue: DEFAULT_BACKGROUND_STYLE,
              options: BACKGROUND_LABELS,
            },
          },
          {
            name: "Background colour",
            desc: this.backgroundColorDescription,
            // Only the solid backdrop paints with it; hiding the row everywhere
            // else keeps the tab from offering a control that changes nothing.
            visible: () => this.plugin.settings.backgroundStyle === "solid",
            control: {
              type: "color",
              key: "backgroundColor",
              defaultValue: DEFAULT_BACKGROUND_COLOR,
            },
          },
        ],
      },
    ];
  }

  /** Imperative fallback for Obsidian versions without the declarative API. */
  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    this.addSectionHeading(containerEl, "Rendering");
    this.addStyleRow(containerEl, {
      name: "Default renderer",
      desc: this.description,
      labels: this.plugin.rendererOptions,
      key: "preferredRenderer",
      current: this.plugin.settings.preferredRenderer,
    });
    this.addTextRow(containerEl, {
      name: "Mermaid.js version",
      desc: this.mermaidVersionDescription,
      placeholder: DEFAULT_MERMAID_VERSION,
      value: this.plugin.settings.mermaidVersion,
      key: "mermaidVersion",
    });
    this.addToggleRow(containerEl, {
      name: "ELK layout",
      desc: this.elkDescription,
      value: this.plugin.settings.elkLayout,
      key: "elkLayout",
    });

    this.addSectionHeading(containerEl, "Sizing");
    this.addTextRow(containerEl, {
      name: "Max diagram height",
      desc: this.maxHeightDescription,
      placeholder: "0",
      value: String(this.plugin.settings.maxDiagramHeight),
      key: "maxDiagramHeight",
    });
    this.addStyleRow(containerEl, {
      name: "Default zoom",
      desc: this.zoomDescription,
      labels: INLINE_ZOOM_LABELS,
      key: "defaultZoom",
      current: this.plugin.settings.defaultZoom,
    });

    this.addSectionHeading(containerEl, "Appearance");
    // Each style row reveals the colour picker only for the values that paint
    // with it, mirroring the declarative `visible` conditions above.
    let borderColorRow: Setting | undefined;
    const showBorderColor = (): void =>
      borderColorRow?.settingEl.toggle(this.plugin.settings.borderStyle !== "none");
    this.addStyleRow(containerEl, {
      name: "Border",
      desc: this.borderDescription,
      labels: BORDER_LABELS,
      key: "borderStyle",
      current: this.plugin.settings.borderStyle,
      afterChange: showBorderColor,
    });
    borderColorRow = this.addColorRow(containerEl, {
      name: "Border colour",
      desc: this.borderColorDescription,
      key: "borderColor",
      value: () => this.resolvedBorderColor(),
    });
    showBorderColor();

    let backgroundColorRow: Setting | undefined;
    const showBackgroundColor = (): void =>
      backgroundColorRow?.settingEl.toggle(this.plugin.settings.backgroundStyle === "solid");
    this.addStyleRow(containerEl, {
      name: "Background",
      desc: this.backgroundDescription,
      labels: BACKGROUND_LABELS,
      key: "backgroundStyle",
      current: this.plugin.settings.backgroundStyle,
      afterChange: showBackgroundColor,
    });
    backgroundColorRow = this.addColorRow(containerEl, {
      name: "Background colour",
      desc: this.backgroundColorDescription,
      key: "backgroundColor",
      value: () => this.resolvedBackgroundColor(),
    });
    showBackgroundColor();
  }

  /** A dropdown row that persists through {@link setControlValue}. */
  private addStyleRow(
    containerEl: HTMLElement,
    row: {
      name: string;
      desc: string;
      labels: Record<string, string>;
      key: string;
      current: string;
      afterChange?: () => void;
    },
  ): void {
    new Setting(containerEl)
      .setName(row.name)
      .setDesc(row.desc)
      .addDropdown((dropdown) => {
        for (const [value, label] of Object.entries(row.labels)) dropdown.addOption(value, label);
        dropdown.setValue(row.current);
        dropdown.onChange((value) => {
          void this.setControlValue(row.key, value).then(row.afterChange);
        });
      });
  }

  /** A single-line text row. */
  private addTextRow(
    containerEl: HTMLElement,
    row: { name: string; desc: string; placeholder: string; value: string; key: string },
  ): void {
    new Setting(containerEl)
      .setName(row.name)
      .setDesc(row.desc)
      .addText((text) => {
        text
          .setPlaceholder(row.placeholder)
          .setValue(row.value)
          .onChange((value) => void this.setControlValue(row.key, value));
      });
  }

  /** A boolean toggle row. */
  private addToggleRow(
    containerEl: HTMLElement,
    row: { name: string; desc: string; value: boolean; key: string },
  ): void {
    new Setting(containerEl)
      .setName(row.name)
      .setDesc(row.desc)
      .addToggle((toggle) => {
        toggle.setValue(row.value).onChange((value) => void this.setControlValue(row.key, value));
      });
  }

  /** A heading above a section of the imperative fallback. */
  private addSectionHeading(containerEl: HTMLElement, title: string): void {
    new Setting(containerEl).setName(title).setHeading();
  }

  /** A colour row; the caller decides when it is visible. */
  private addColorRow(
    containerEl: HTMLElement,
    row: { name: string; desc: string; key: string; value: () => string },
  ): Setting {
    return new Setting(containerEl)
      .setName(row.name)
      .setDesc(row.desc)
      .addColorPicker((picker) => {
        picker.setValue(row.value());
        picker.onChange((value) => void this.setControlValue(row.key, value));
      });
  }

  getControlValue(key: string): unknown {
    if (key === "preferredRenderer") return this.plugin.settings.preferredRenderer;
    if (key === "mermaidVersion") return this.plugin.settings.mermaidVersion;
    if (key === "elkLayout") return this.plugin.settings.elkLayout;
    if (key === "maxDiagramHeight") return String(this.plugin.settings.maxDiagramHeight);
    if (key === "defaultZoom") return this.plugin.settings.defaultZoom;
    if (key === "borderStyle") return this.plugin.settings.borderStyle;
    if (key === "borderColor") return this.resolvedBorderColor();
    if (key === "backgroundStyle") return this.plugin.settings.backgroundStyle;
    if (key === "backgroundColor") return this.resolvedBackgroundColor();
    return undefined;
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    if (key === "preferredRenderer") {
      if (!isDiagramRenderer(value) || !(value in this.plugin.rendererOptions)) return;
      this.plugin.settings.preferredRenderer = value;
    } else if (key === "mermaidVersion") {
      if (typeof value !== "string" || validateMermaidModuleInput(value)) return;
      const version = normalizeMermaidVersion(value);
      if (version === this.plugin.settings.mermaidVersion) return;
      this.plugin.settings.mermaidVersion = version;
      this.plugin.mermaidModuleChanged();
    } else if (key === "elkLayout") {
      if (typeof value !== "boolean" || value === this.plugin.settings.elkLayout) return;
      this.plugin.settings.elkLayout = value;
      this.plugin.mermaidModuleChanged();
    } else if (key === "maxDiagramHeight") {
      const parsed = Number.parseInt(String(value), 10);
      if (!Number.isFinite(parsed) || parsed < 0) return;
      if (parsed === this.plugin.settings.maxDiagramHeight) return;
      this.plugin.settings.maxDiagramHeight = parsed;
    } else if (key === "defaultZoom") {
      if (!isInlineZoom(value)) return;
      this.plugin.settings.defaultZoom = value;
    } else if (key === "borderStyle") {
      if (!isBorderStyle(value)) return;
      this.plugin.settings.borderStyle = value;
    } else if (key === "borderColor") {
      const color = normalizeHexColor(value);
      if (color === null) return;
      this.plugin.settings.borderColor = color;
    } else if (key === "backgroundStyle") {
      if (!isBackgroundStyle(value)) return;
      this.plugin.settings.backgroundStyle = value;
    } else if (key === "backgroundColor") {
      const color = normalizeHexColor(value);
      if (color === null) return;
      this.plugin.settings.backgroundColor = color;
    } else {
      return;
    }
    // Only renderer-level changes need a re-mount; colours and frames repaint in
    // place, so dragging the picker does not re-render every open diagram.
    await this.plugin.saveSettings({
      rerender:
        key === "preferredRenderer" || key === "mermaidVersion" || key === "elkLayout",
      resetMode: key === "preferredRenderer",
      resetZoom: key === "defaultZoom",
    });
    // `visible` is evaluated per render: colours and frames gained or lost a row.
    if (key === "borderStyle" || key === "backgroundStyle") this.refreshDefinitions();
  }

  private readonly mermaidVersionDescription =
    "Mermaid.js version fetched from the CDN at runtime. latest follows the newest " +
    "release; enter a version such as 13.0.0, or an http(s) URL to a self-hosted " +
    "mermaid.esm.min.mjs entry.";

  private readonly elkDescription =
    "Lay out flowcharts, class, state, ER, and requirement diagrams with ELK when " +
    "Mermaid.js renders them. Other diagram types keep their normal layout.";

  private readonly maxHeightDescription =
    "Tallest an inline diagram may get, in pixels; 0 means no limit. " +
    "Taller diagrams are clipped and can be dragged, or opened in the pop-out viewer.";

  private readonly zoomDescription =
    "How an inline diagram fills its space. Fit width: full-width, height follows. " +
    "Contain: whole diagram inside the height limit. " +
    "The per-block toolbar cycles this.";
  private readonly borderDescription =
    "Frame drawn around each diagram. Hairline, Dashed and Double draw an outline, " +
    "Accent bar marks the left edge, Glow rings it. A border never adds a fill — " +
    "that is the Background setting.";
  private readonly backgroundDescription =
    "Backdrop behind each diagram: a dot or grid pattern, or a solid fill in the " +
    "colour below. Patterns use the theme's border colour.";
  private readonly backgroundColorDescription =
    "Fill used by the Solid background. It starts from your theme's secondary " +
    "background; picking a colour stores that exact value.";
  private readonly borderColorDescription =
    "Colour of the border. It starts from the style's own theme colour (accent for " +
    "Accent bar and Glow, the theme border colour otherwise); picking a colour stores it.";
  private readonly description =
    "Which renderer new mermaid blocks start in. The per-block toolbar still overrides it, " +
    "and unsupported types use an available renderer.";

  /** Backdrop colour the picker shows: the stored one, else the theme's. */
  private resolvedBackgroundColor(): string {
    return (
      this.plugin.settings.backgroundColor ||
      themeHexColor("--background-secondary") ||
      "#ffffff"
    );
  }

  /** Border colour the picker shows: the stored one, else the style's theme colour. */
  private resolvedBorderColor(): string {
    const { borderColor, borderStyle } = this.plugin.settings;
    const accent = borderStyle === "accent" || borderStyle === "glow";
    return (
      borderColor ||
      themeHexColor(accent ? "--interactive-accent" : "--background-modifier-border") ||
      (accent ? "#7b6cf6" : "#dcdde1")
    );
  }

  /**
   * Refresh the declarative rows after a change that affects `visible`. Older
   * hosts render {@link display} instead and have nothing to update.
   */
  private refreshDefinitions(): void {
    // `SettingTab.update` exists only where the declarative API does (1.13+);
    // the plugin still supports older hosts, so the call is feature-detected
    // rather than assumed.
    const tab = this as unknown as { update?: () => void };
    if (typeof tab.update === "function") tab.update();
  }
}
