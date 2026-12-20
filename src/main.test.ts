import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { render as renderPeleSvg } from "pele";
import * as obsidian from "obsidian";

import { DIAGRAM_VIEW_TYPE, type DiagramView } from "./diagram-view";
import { importMermaidModule } from "./mermaid-custom";
import BetterMermaidPlugin, {
  BetterMermaidSettingTab,
  allowedModes,
  appendSvg,
  DEFAULT_MODE,
  defaultModeFor,
  extractDiagramType,
  findMermaidFences,
  modeKey,
  mountMermaidBlock,
  pickMode,
  renderError,
  requiresGridLayout,
  supportsElkLayout,
  type ViewMode,
} from "./main";

import type { InlineZoom } from "./inline-zoom";

vi.mock("./mermaid-custom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mermaid-custom")>();
  return { ...actual, importMermaidModule: vi.fn() };
});

// Only `render` is mocked: `supports` runs the real detector so the mode sets
// under test reflect what pele actually accepts.
vi.mock("pele", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pele")>();
  return { ...actual, render: vi.fn() };
});

const SUPPORTED_MODES: ViewMode[] = ["pele", "system", "mermaid", "all", "source"];
const HOST_MODES: ViewMode[] = ["system", "mermaid", "all", "source"];
const REMOTE_TEST_URL = "https://cdn.jsdelivr.net/npm/mermaid@13.0.0/dist/mermaid.esm.min.mjs";

// Test-only controls on the obsidian mock (not in the real obsidian types).
const { __setMermaidRender, __failNextLoad, __loadMermaidCalls, __resetMermaid } =
  obsidian as unknown as {
    __setMermaidRender: (
      fn: (id: string, source: string) => Promise<{ svg?: string } | string>,
    ) => void;
    __failNextLoad: (times?: number) => void;
    __loadMermaidCalls: () => number;
    __resetMermaid: () => void;
  };

const renderPele = renderPeleSvg as unknown as Mock;
const loadRemote = importMermaidModule as unknown as Mock;

interface RemoteEngine {
  initialize: Mock;
  render: Mock;
}

function remoteEngine(svg = '<svg id="remote-output"></svg>'): RemoteEngine {
  const engine: RemoteEngine = {
    initialize: vi.fn(),
    render: vi.fn(async () => ({ svg })),
  };
  return engine;
}

function stubRemote(engine = remoteEngine(), elk = false): RemoteEngine {
  loadRemote.mockResolvedValue({ engine, elk });
  return engine;
}

/** Build a fresh plugin instance for a render call. */
function makePlugin(): BetterMermaidPlugin {
  return new BetterMermaidPlugin({} as never, {} as never);
}

/** Reach the plugin's private members at runtime for white-box assertions. */
function internals(plugin: BetterMermaidPlugin): {
  handleMermaid: (s: string, e: HTMLElement, c: unknown) => Promise<void>;
  renderSystemInto: (slot: HTMLElement, source: string) => Promise<void>;
  renderMermaidJsInto: (slot: HTMLElement, source: string) => Promise<void>;
} {
  return plugin as unknown as never;
}

function stubLoadData(plugin: BetterMermaidPlugin, value: unknown): void {
  Object.assign(plugin as object, { loadData: () => Promise.resolve(value) });
}

function stubSaveData(plugin: BetterMermaidPlugin, saveData: Mock): void {
  Object.assign(plugin as object, { saveData });
}

function workspaceStub(): Record<string, unknown> {
  return {
    getLeavesOfType: () => [],
    updateOptions: vi.fn(),
    containerEl: document.createElement("div"),
  };
}

/** Settle lazily-fired async renders after a mount/click. */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

/** Drive a single mermaid code block through the plugin's Reading View router. */
async function route(
  plugin: BetterMermaidPlugin,
  source: string,
  el: HTMLElement,
): Promise<void> {
  await internals(plugin).handleMermaid(source, el, { sourcePath: "note.md" });
}

function chooseMode(root: HTMLElement, mode: ViewMode): void {
  const select = root.querySelector("select")!;
  select.value = mode;
  expect(select.value).toBe(mode);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function offeredModes(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll("option"), (option) => option.value);
}

/** A minimal mutable mode holder for direct controller tests. */
function modeHolder(initial: ViewMode = DEFAULT_MODE): {
  getMode: () => ViewMode;
  setMode: (m: ViewMode) => void;
  current: () => ViewMode;
} {
  let mode = initial;
  return { getMode: () => mode, setMode: (m) => (mode = m), current: () => mode };
}

beforeEach(() => {
  loadRemote.mockReset();
  renderPele.mockReset();
  renderPele.mockReturnValue({ svg: '<svg id="pele-output">x</svg>', type: "flowchart" });
  __resetMermaid();
});

// --- extractDiagramType --------------------------------------------------------

describe("extractDiagramType", () => {
  it.each([
    ["graph TD", "graph"],
    ["flowchart LR", "flowchart"],
    ["stateDiagram-v2", "statediagram-v2"],
    ["sequenceDiagram", "sequencediagram"],
    ["classDiagram", "classdiagram"],
    ["erDiagram", "erdiagram"],
    ["xychart-beta", "xychart-beta"],
  ])("reads the lowercased type from %j", (source, expected) => {
    expect(extractDiagramType(source)).toBe(expected);
  });

  it("skips leading blank lines, directives, and YAML frontmatter", () => {
    expect(extractDiagramType("\n\n   \nflowchart TD\n  A --> B")).toBe("flowchart");
    expect(
      extractDiagramType("%%{init: {'theme':'dark'}}%%\n%% a comment\nsequenceDiagram\n  A->>B: hi"),
    ).toBe("sequencediagram");
    expect(
      extractDiagramType("---\ntitle: My Diagram\nconfig:\n  theme: forest\n---\ngraph LR\n  X --> Y"),
    ).toBe("graph");
  });

  it("returns null for an empty or comment-only source", () => {
    expect(extractDiagramType("")).toBeNull();
    expect(extractDiagramType("\n%% just a comment\n   \n%%{init: {}}%%\n")).toBeNull();
  });
});

describe("modeKey", () => {
  it("keys on the trimmed source so surrounding whitespace does not split a block", () => {
    expect(modeKey("  flowchart TD\n A-->B  ")).toBe("flowchart TD\n A-->B");
    expect(modeKey("flowchart TD\n A-->B")).toBe(modeKey("\nflowchart TD\n A-->B\n"));
  });
});

// --- Reading View routing (handleMermaid) --------------------------------------

describe("Reading View routing", () => {
  const FLOW = "flowchart TD\n  A --> B";

  it("defaults to System, renders it eagerly, and leaves Mermaid.js and Pele lazy", async () => {
    __setMermaidRender(async () => ({ svg: '<svg id="sys"></svg>' }));
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, FLOW, el);

    expect(el.querySelector(".abm-block")).not.toBeNull();
    expect(el.querySelector(".abm-view-system svg#sys")).not.toBeNull();
    expect(offeredModes(el)).toEqual(SUPPORTED_MODES);
    expect(__loadMermaidCalls()).toBe(1);
    expect(renderPele).not.toHaveBeenCalled();
    expect(loadRemote).not.toHaveBeenCalled();
  });

  it("renders Pele eagerly when it is the preferred renderer", async () => {
    const plugin = makePlugin();
    plugin.settings.preferredRenderer = "pele";
    const el = document.createElement("div");

    await route(plugin, FLOW, el);

    expect(renderPele).toHaveBeenCalledTimes(1);
    expect((el.querySelector(".abm-block") as HTMLElement).dataset.mode).toBe("pele");
    expect(el.querySelector(".abm-pele svg")).not.toBeNull();
  });

  it("owns a block with no extractable type and defaults to System", async () => {
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, "\n%% only a comment\n   \n", el);
    await flush();

    expect((el.querySelector(".abm-block") as HTMLElement).dataset.mode).toBe("system");
    expect(offeredModes(el)).toEqual(["system", "source"]);
    expect(__loadMermaidCalls()).toBe(1);
  });
});

// --- No-double-render invariant ------------------------------------------------

describe("no-double-render invariant", () => {
  const FLOW = "flowchart TD\n  A --> B";
  const nativeScanCount = (root: HTMLElement): number =>
    root.querySelectorAll("code.language-mermaid").length;

  it("an owned block in System mode exposes zero native-renderable nodes", async () => {
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, FLOW, el);

    expect(el.querySelector(".abm-block")).not.toBeNull();
    expect(nativeScanCount(el)).toBe(0);
    expect(el.querySelector(".abm-view-source code.abm-source-code")).not.toBeNull();
  });

  it("is idempotent: a rebuild pass yields the same zero-node result", async () => {
    const plugin = makePlugin();

    const first = document.createElement("div");
    await route(plugin, FLOW, first);
    const second = document.createElement("div");
    await route(plugin, FLOW, second);

    expect(nativeScanCount(first)).toBe(0);
    expect(nativeScanCount(second)).toBe(0);
    expect(second.querySelector(".abm-block")).not.toBeNull();
  });

  it("System output is confined to the System slot and emits no code.language-mermaid", async () => {
    __setMermaidRender(async () => ({ svg: '<svg id="sys">x</svg>' }));
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, FLOW, el);
    chooseMode(el, "all");
    await flush();

    const systemSlot = el.querySelector(".abm-view-system") as HTMLElement;
    expect(systemSlot.querySelector("svg#sys")).not.toBeNull();
    expect(nativeScanCount(el)).toBe(0);
  });
});

// --- System render via loadMermaid ---------------------------------------------

describe("renderSystemInto (loadMermaid)", () => {
  it("loads mermaid, renders, and injects the SVG into the slot", async () => {
    __setMermaidRender(async (id) => ({ svg: `<svg id="${id}">x</svg>` }));
    const plugin = makePlugin();
    const slot = document.createElement("div");

    await internals(plugin).renderSystemInto(slot, "timeline\n title T");

    expect(__loadMermaidCalls()).toBe(1);
    expect(slot.querySelector("svg")).not.toBeNull();
    expect(slot.querySelector("code.language-mermaid")).toBeNull();
  });

  it("loads mermaid at most once across multiple System renders (cached)", async () => {
    const plugin = makePlugin();
    await internals(plugin).renderSystemInto(document.createElement("div"), "timeline\n a");
    await internals(plugin).renderSystemInto(document.createElement("div"), "gantt\n b");

    expect(__loadMermaidCalls()).toBe(1);
  });

  it("accepts a bare-string render result", async () => {
    __setMermaidRender(async () => "<svg id=\"bare\">x</svg>");
    const plugin = makePlugin();
    const slot = document.createElement("div");

    await internals(plugin).renderSystemInto(slot, "pie\n title P");

    expect(slot.querySelector("svg#bare")).not.toBeNull();
  });

  it("shows an error box in the slot when mermaid.render rejects", async () => {
    __setMermaidRender(async () => {
      throw new Error("mermaid boom");
    });
    const plugin = makePlugin();
    const slot = document.createElement("div");

    await internals(plugin).renderSystemInto(slot, "pie\n bad");

    const errorBox = slot.querySelector(".abm-error");
    expect(errorBox).not.toBeNull();
    expect((errorBox as HTMLElement).textContent).toContain("mermaid boom");
  });

  it("retries after a failed load instead of poisoning the cache", async () => {
    __failNextLoad(1);
    const plugin = makePlugin();

    const slot1 = document.createElement("div");
    await internals(plugin).renderSystemInto(slot1, "timeline\n a");
    expect(slot1.querySelector(".abm-error")).not.toBeNull();

    const slot2 = document.createElement("div");
    await internals(plugin).renderSystemInto(slot2, "timeline\n a");
    expect(slot2.querySelector("svg")).not.toBeNull();
    expect(__loadMermaidCalls()).toBe(2);
  });
});

// --- Mermaid.js render path -----------------------------------------------------

describe("Mermaid.js CDN render path", () => {
  const FLOW = "flowchart TD\n  A --> B";

  it("defaults to latest from jsDelivr and renders the SVG into the slot", async () => {
    const engine = stubRemote(remoteEngine('<svg id="cdn"></svg>'));
    const plugin = makePlugin();
    plugin.settings.mermaidVersion = "latest";
    const slot = document.createElement("div");

    await internals(plugin).renderMermaidJsInto(slot, FLOW);

    expect(loadRemote).toHaveBeenCalledWith(
      "https://cdn.jsdelivr.net/npm/mermaid@latest/dist/mermaid.esm.min.mjs",
      expect.any(Function),
      undefined,
      { elk: false },
    );
    expect(engine.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: "strict", theme: "default" }),
    );
    expect(engine.render).toHaveBeenCalledWith(expect.stringMatching(/^abm-js-/), FLOW);
    expect(slot.querySelector("svg#cdn")).not.toBeNull();
    expect(slot.querySelector(".abm-error")).toBeNull();
  });

  it("loads the configured version URL", async () => {
    stubRemote();
    const plugin = makePlugin();
    plugin.settings.mermaidVersion = REMOTE_TEST_URL;

    await internals(plugin).renderMermaidJsInto(document.createElement("div"), FLOW);

    expect(loadRemote.mock.calls[0][0]).toBe(REMOTE_TEST_URL);
  });

  it("applies the ELK init directive when the toggle is on and the type supports it", async () => {
    const engine = stubRemote(remoteEngine(), true);
    const plugin = makePlugin();
    plugin.settings.mermaidVersion = REMOTE_TEST_URL;
    plugin.settings.elkLayout = true;

    await internals(plugin).renderMermaidJsInto(document.createElement("div"), FLOW);

    expect(loadRemote.mock.calls[0][3]).toEqual({ elk: true });
    expect(engine.render.mock.calls[0][1]).toBe(FLOW + '\n%%{init: {"layout":"elk"}}%%');
  });

  it("leaves non-ELK diagram types and engines without ELK untouched", async () => {
    const flowEngine = stubRemote(remoteEngine(), true);
    const plugin = makePlugin();
    plugin.settings.mermaidVersion = REMOTE_TEST_URL;
    plugin.settings.elkLayout = true;
    await internals(plugin).renderMermaidJsInto(
      document.createElement("div"),
      "sequenceDiagram\n A->>B: hi",
    );
    expect(flowEngine.render.mock.calls[0][1]).toBe("sequenceDiagram\n A->>B: hi");

    const unavailable = stubRemote(remoteEngine(), false);
    const other = makePlugin();
    other.settings.mermaidVersion = REMOTE_TEST_URL;
    other.settings.elkLayout = true;
    await internals(other).renderMermaidJsInto(
      document.createElement("div"),
      "classDiagram\n A <|-- B",
    );
    expect(unavailable.render.mock.calls[0][1]).toBe("classDiagram\n A <|-- B");
  });

  it("shows an error box when loading or rendering fails", async () => {
    loadRemote.mockRejectedValue(new Error("cdn boom"));
    const plugin = makePlugin();
    const source = "flowchart TD\n  A --> B";
    const slot = document.createElement("div");

    await internals(plugin).renderMermaidJsInto(slot, source);

    const errorBox = slot.querySelector(".abm-error") as HTMLElement;
    expect(errorBox).not.toBeNull();
    expect(errorBox.textContent).toContain("Mermaid.js");
    expect(errorBox.textContent).toContain("cdn boom");
    expect((errorBox.querySelector("pre code") as HTMLElement).textContent).toBe(source);
  });

  it("caches the engine per version and ELK flag, and clears on settings change", async () => {
    stubRemote();
    const plugin = makePlugin();
    const slot = () => document.createElement("div");

    await internals(plugin).renderMermaidJsInto(slot(), FLOW);
    await internals(plugin).renderMermaidJsInto(slot(), FLOW);
    expect(loadRemote).toHaveBeenCalledTimes(1);

    plugin.settings.mermaidVersion = REMOTE_TEST_URL;
    await internals(plugin).renderMermaidJsInto(slot(), FLOW);
    expect(loadRemote).toHaveBeenCalledTimes(2);

    plugin.settings.elkLayout = true;
    await internals(plugin).renderMermaidJsInto(slot(), FLOW);
    expect(loadRemote).toHaveBeenCalledTimes(3);
  });

  it("rejects an unusable stored module URL", async () => {
    const plugin = makePlugin();
    plugin.settings.mermaidVersion = "./local/mermaid.mjs";
    const slot = document.createElement("div");

    await internals(plugin).renderMermaidJsInto(slot, FLOW);

    expect(slot.querySelector(".abm-error")?.textContent).toContain("http(s) URL");
    expect(loadRemote).not.toHaveBeenCalled();
  });
});

// --- mountMermaidBlock controller ----------------------------------------------

describe("mountMermaidBlock", () => {
  const SOURCE = "flowchart TD\n  A --> B";

  it("defaults to System, renders it eagerly, and renders other modes lazily", async () => {
    const host = document.createElement("div");
    const renderS = vi.fn();
    const renderM = vi.fn();
    const mode = modeHolder("system");

    const { container, ready } = mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: mode.getMode,
      setMode: mode.setMode,
      renderers: { system: renderS, mermaid: renderM },
    });
    await ready;

    expect(container.dataset.mode).toBe("system");
    expect(renderS).toHaveBeenCalledTimes(1);
    expect(renderM).not.toHaveBeenCalled();
    const select = container.querySelector("select")!;
    expect(select.value).toBe("system");
    expect(select.getAttribute("aria-label")).toBe("Diagram view");
  });

  it("switches modes: renders once and caches across later switches", () => {
    const host = document.createElement("div");
    const renderM = vi.fn();
    const mode = modeHolder("system");

    const { container } = mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: mode.getMode,
      setMode: mode.setMode,
      renderers: { system: vi.fn(), pele: vi.fn(), mermaid: renderM },
    });

    chooseMode(container, "mermaid");
    expect(container.dataset.mode).toBe("mermaid");
    expect(mode.current()).toBe("mermaid");
    expect(renderM).toHaveBeenCalledTimes(1);

    chooseMode(container, "all");
    expect(container.dataset.mode).toBe("all");
    expect(renderM).toHaveBeenCalledTimes(1);

    chooseMode(container, "source");
    expect(container.dataset.mode).toBe("source");
  });

  it("the Source view carries no language-mermaid class", () => {
    const host = document.createElement("div");
    mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: () => "source",
      setMode: vi.fn(),
      renderers: { system: vi.fn(), mermaid: vi.fn() },
    });

    expect(host.querySelector(".abm-view-source code.abm-source-code")?.textContent).toBe(SOURCE);
    expect(host.querySelector("code.language-mermaid")).toBeNull();
  });

  it("restores a remembered mode on (re)mount, rendering every view for All", () => {
    const host = document.createElement("div");
    const renderS = vi.fn();
    const renderP = vi.fn();
    const renderM = vi.fn();

    const { container } = mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: () => "all",
      setMode: vi.fn(),
      renderers: { pele: renderP, system: renderS, mermaid: renderM },
    });

    expect(container.dataset.mode).toBe("all");
    expect(renderP).toHaveBeenCalledTimes(1);
    expect(renderS).toHaveBeenCalledTimes(1);
    expect(renderM).toHaveBeenCalledTimes(1);
  });

  it("offers only the given modes and never creates slots for absent ones", () => {
    const host = document.createElement("div");
    const renderS = vi.fn();
    const renderP = vi.fn();

    const { container } = mountMermaidBlock({
      host,
      source: "zenuml\n  A -> B",
      modes: ["system", "source"],
      getMode: () => "system",
      setMode: vi.fn(),
      renderers: { pele: renderP, system: renderS },
    });

    expect(offeredModes(container)).toEqual(["system", "source"]);
    expect(container.querySelector(".abm-view-pele")).toBeNull();
    expect(container.querySelector(".abm-view-mermaid")).toBeNull();
    expect(renderP).not.toHaveBeenCalled();
    expect(renderS).toHaveBeenCalledTimes(1);
  });
});

// --- per-type default mode & option set ----------------------------------------

describe("defaultModeFor / allowedModes / getMode clamping", () => {
  it("legacy hosts offer Pele, System, Mermaid.js, All and Source for common types", () => {
    expect(allowedModes("flowchart TD\n A-->B")).toEqual(SUPPORTED_MODES);
    expect(defaultModeFor("flowchart TD\n A-->B")).toBe("system");
  });

  it("hosts with Pele offer System and Mermaid.js without a duplicate Pele", () => {
    expect(allowedModes("flowchart TD\n A-->B", () => true)).toEqual(HOST_MODES);
    expect(defaultModeFor("flowchart TD\n A-->B", "mermaid")).toBe("mermaid");
  });

  it("preferring a renderer the type lacks falls back to System, then another renderer", () => {
    expect(defaultModeFor("zenuml\n A->B", "pele")).toBe("system");
    expect(defaultModeFor(["system", "source"], "pele")).toBe("system");
    expect(defaultModeFor(["mermaid", "source"], "system")).toBe("mermaid");
  });

  it("keeps the host error path for unrecognized source types", () => {
    expect(allowedModes("zenuml", () => true)).toEqual(["system", "source"]);
    expect(allowedModes('railroad-ebnf-beta\nrule = "x";', () => false)).toEqual([
      "mermaid",
      "source",
    ]);
  });

  it("getMode clamps a remembered mode to the type's allowed set", () => {
    const plugin = makePlugin();
    const gantt = "gantt\n  title G";

    plugin.setMode(gantt, "source");
    expect(plugin.getMode(gantt)).toBe("source");

    plugin.setMode(gantt, "nonsense" as unknown as ViewMode);
    expect(plugin.getMode(gantt)).toBe("system");
  });

  it("getMode returns the preferred default when nothing is remembered", () => {
    const plugin = makePlugin();
    expect(plugin.getMode("flowchart TD\n A-->B")).toBe("system");
    plugin.settings.preferredRenderer = "mermaid";
    expect(plugin.getMode("flowchart TD\n A-->B")).toBe("mermaid");
  });
});

describe("grid layout sources", () => {
  const grid = [
    "---",
    "config:",
    "  layout: grid",
    "---",
    "flowchart TB",
    "  A@{ row: 1, column: 1 } --> B@{ row: 2, column: 1 }",
  ].join("\n");

  it("detects grid frontmatter and init directives", () => {
    expect(requiresGridLayout(grid)).toBe(true);
    expect(requiresGridLayout('%%{init: {"layout": "grid"}}%%\nflowchart TB\n A-->B')).toBe(true);
    expect(requiresGridLayout("flowchart TB\n A-->B")).toBe(false);
  });

  it("defaults a grid diagram to Mermaid.js even when another renderer is preferred", () => {
    const modes = allowedModes(grid, () => true);
    expect(modes).toContain("mermaid");
    expect(pickMode(grid, modes, "system")).toBe("mermaid");
    expect(pickMode("flowchart TB\n A-->B", modes, "system")).toBe("system");
  });
});

describe("supportsElkLayout", () => {
  it("covers the diagram families that use the ELK layout", () => {
    for (const declaration of [
      "graph LR;",
      "flowchart-elk LR",
      "classDiagram-v2",
      "stateDiagram",
      "erDiagram",
      "requirementDiagram",
    ]) {
      expect(supportsElkLayout(declaration)).toBe(true);
    }
    for (const declaration of ["mindmap", "sequenceDiagram", "pie", "gantt"]) {
      expect(supportsElkLayout(declaration)).toBe(false);
    }
  });
});

// --- renderError ---------------------------------------------------------------

describe("renderError", () => {
  it("stringifies non-Error values and names Awesome Mermaid", () => {
    const el = document.createElement("div");
    renderError(el, "mermaid", "plain string failure", "graph TD");

    const message = el.querySelector(".abm-error-message");
    expect((message as HTMLElement).textContent).toBe("plain string failure");
    expect(el.querySelector(".abm-error-title")?.textContent).toContain("Awesome Mermaid");
  });
});

// --- appendSvg -----------------------------------------------------------------

describe("appendSvg", () => {
  it("parses and appends a valid <svg> as a real DOM node", () => {
    const host = document.createElement("div");
    appendSvg(host, '<svg id="parsed-output"><g>content</g></svg>');

    const svg = host.querySelector("svg");
    expect(svg).not.toBeNull();
    expect((svg as Element).getAttribute("id")).toBe("parsed-output");
    expect(host.querySelectorAll(".abm-container").length).toBe(1);
  });

  it("wraps the diagram in an `.abm-container` when the host is a view slot", () => {
    const host = document.createElement("div");
    host.className = "abm-view abm-view-mermaid";
    appendSvg(host, '<svg id="wrapped"></svg>');

    expect(host.children.length).toBe(1);
    expect(host.firstElementChild!.className).toBe("abm-container");
    expect(host.querySelector(".abm-container > svg#wrapped")).not.toBeNull();
  });

  it("appends straight into a host that is already a container", () => {
    const host = document.createElement("div");
    host.className = "abm-container abm-pele";
    appendSvg(host, '<svg id="direct"></svg>');

    expect(host.classList.contains("abm-container")).toBe(true);
    expect(host.querySelectorAll("svg").length).toBe(1);
    expect(host.firstElementChild!.getAttribute("id")).toBe("direct");
  });

  it("binds the appended node to the host's owner document", () => {
    const host = document.createElement("div");
    appendSvg(host, "<svg>content</svg>");

    expect((host.firstChild as Element).ownerDocument).toBe(host.ownerDocument);
  });

  it("throws when the parsed root is not an <svg> element", () => {
    const host = document.createElement("div");
    expect(() => appendSvg(host, "this is not svg")).toThrow(/invalid SVG/i);
  });

  it("recovers diagrams with HTML-style <br> labels via the HTML-parser fallback", () => {
    const host = document.createElement("div");
    appendSvg(
      host,
      '<svg id="html-labels"><foreignObject><div><p>A<br>B</p></div></foreignObject></svg>',
    );

    const svg = host.querySelector("svg");
    expect(svg).not.toBeNull();
    expect((svg as Element).getAttribute("id")).toBe("html-labels");
    expect(svg!.querySelector("br")).not.toBeNull();
  });

  it("still throws when neither parse yields an <svg> element", () => {
    const host = document.createElement("div");
    expect(() => appendSvg(host, "<div>no diagram here</div>")).toThrow(/invalid SVG/i);
  });

  it("normalises the root SVG to its viewBox size and drops inline sizing", () => {
    const host = document.createElement("div");
    appendSvg(
      host,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="100%" ' +
        'style="max-width:696px;height:auto;background:#fff"><g/></svg>',
    );
    const svg = host.querySelector("svg")!;
    expect(svg.getAttribute("style")).toBe("background:#fff");
    expect(svg.getAttribute("width")).toBe("400");
    expect(svg.getAttribute("height")).toBe("300");
  });
});

// --- findMermaidFences ---------------------------------------------------------

describe("findMermaidFences", () => {
  it("locates a single mermaid fence and extracts its inner source", () => {
    const doc = "intro\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\noutro";
    const fences = findMermaidFences(doc);

    expect(fences).toHaveLength(1);
    expect(fences[0].source).toBe("flowchart TD\n  A --> B");
    expect(doc.slice(fences[0].from, fences[0].from + 3)).toBe("```");
  });

  it("locates multiple fences in document order", () => {
    const doc = "```mermaid\ngraph TD\n```\ntext\n```mermaid\npie\n```";
    const fences = findMermaidFences(doc);

    expect(fences.map((f) => f.source)).toEqual(["graph TD", "pie"]);
  });

  it("ignores fences for other languages", () => {
    const doc = "```js\nconst a = 1;\n```\n\n```python\nx = 2\n```";
    expect(findMermaidFences(doc)).toHaveLength(0);
  });

  it("supports tilde fences and matching closing markers", () => {
    const doc = "~~~mermaid\nsequenceDiagram\n  A->>B: hi\n~~~";
    const fences = findMermaidFences(doc);

    expect(fences).toHaveLength(1);
    expect(fences[0].source).toBe("sequenceDiagram\n  A->>B: hi");
  });

  it("returns no fences for an unterminated block", () => {
    const doc = "```mermaid\nflowchart TD\n  A --> B";
    expect(findMermaidFences(doc)).toHaveLength(0);
  });
});

// --- Live Preview widget rendering (renderWidget) ------------------------------

describe("renderWidget", () => {
  it("mounts a toggleable container and renders the default System view", async () => {
    __setMermaidRender(async () => ({ svg: '<svg id="lp-sys">x</svg>' }));
    const plugin = makePlugin();

    const host = plugin.renderWidget("flowchart TD\n  A --> B");
    await flush();

    expect(host.querySelector(".abm-block")).not.toBeNull();
    expect(host.querySelector(".abm-view-system svg#lp-sys")).not.toBeNull();
    expect(__loadMermaidCalls()).toBe(1);
    expect(host.querySelector("code.language-mermaid")).toBeNull();
  });

  it("opens the native picker without passing the press to the editor", () => {
    const host = makePlugin().renderWidget("flowchart TD\n  A --> B");
    const editorMouseDown = vi.fn();
    host.addEventListener("mousedown", editorMouseDown);
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    host.querySelector("select")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(editorMouseDown).not.toHaveBeenCalled();
  });

  it("switches to Mermaid.js on the widget container without a rebuild", async () => {
    __setMermaidRender(async () => ({ svg: '<svg id="lp-sys2">x</svg>' }));
    const engine = stubRemote(remoteEngine('<svg id="lp-remote"></svg>'));
    const plugin = makePlugin();
    const source = "flowchart TD\n  A --> B";
    const host = plugin.renderWidget(source);
    await flush();

    chooseMode(host, "mermaid");
    await flush();

    const container = host.querySelector<HTMLElement>(".abm-block")!;
    expect(container.dataset.mode).toBe("mermaid");
    expect(plugin.getMode(source)).toBe("mermaid");
    expect(engine.render).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".abm-view-mermaid svg#lp-remote")).not.toBeNull();
  });
});

// --- Pele render path ----------------------------------------------------------

describe("pele render path", () => {
  const FLOW = "flowchart TD\n  A --> B";

  it("stays lazy under the default System renderer", async () => {
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, FLOW, el);

    expect(renderPele).not.toHaveBeenCalled();
    expect(el.querySelector(".abm-pele")).toBeNull();
    expect(el.querySelector('option[value="pele"]')).not.toBeNull();
  });

  it("renders Pele for a gantt diagram when Pele is preferred", async () => {
    const plugin = makePlugin();
    plugin.settings.preferredRenderer = "pele";
    const el = document.createElement("div");

    await route(plugin, "gantt\n  title G", el);
    await flush();

    expect(renderPele).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".abm-pele svg")).not.toBeNull();
    expect(__loadMermaidCalls()).toBe(0);
  });

  it("shows an .abm-error box when pele rejects the source", async () => {
    renderPele.mockImplementation(() => {
      throw new Error("pele boom");
    });
    const plugin = makePlugin();
    plugin.settings.preferredRenderer = "pele";
    const el = document.createElement("div");
    const source = "flowchart TD\n  A --> B";

    await route(plugin, source, el);

    const errorBox = el.querySelector(".abm-error");
    expect(errorBox).not.toBeNull();
    const text = (errorBox as HTMLElement).textContent ?? "";
    expect(text).toContain("pele");
    expect(text).toContain("pele boom");
    expect((el.querySelector(".abm-error pre code") as HTMLElement).textContent).toBe(source);
  });

  it("renders Pele in Live Preview when preferred", () => {
    const plugin = makePlugin();
    plugin.settings.preferredRenderer = "pele";

    const host = plugin.renderWidget(FLOW);

    expect(renderPele).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".abm-pele svg")).not.toBeNull();
    expect(host.querySelector(".abm-error")).toBeNull();
  });

  it("switches to Pele lazily, once, when the option is selected", async () => {
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, FLOW, el);
    chooseMode(el, "pele");
    chooseMode(el, "pele");
    await flush();

    expect(renderPele).toHaveBeenCalledTimes(1);
    expect((el.querySelector(".abm-block") as HTMLElement).dataset.mode).toBe("pele");
    expect(plugin.getMode(FLOW)).toBe("pele");
  });

  it("omits the Pele option for a type pele cannot draw", async () => {
    const plugin = makePlugin();
    const el = document.createElement("div");

    await route(plugin, "zenuml\n  A -> B", el);
    await flush();

    expect(el.querySelector('option[value="pele"]')).toBeNull();
    expect(offeredModes(el)).toEqual(["system", "source"]);
  });
});

// --- settings ------------------------------------------------------------------

describe("settings", () => {
  it("defaults to System, Mermaid.js latest, and ELK off", async () => {
    const plugin = makePlugin();
    stubLoadData(plugin, null);
    await plugin.loadSettings();

    expect(plugin.settings.preferredRenderer).toBe("system");
    expect(plugin.settings.mermaidVersion).toBe("latest");
    expect(plugin.settings.elkLayout).toBe(false);
  });

  it("reads stored renderer, version, and ELK values and ignores unknown ones", async () => {
    const plugin = makePlugin();
    stubLoadData(plugin, {
      preferredRenderer: "mermaid",
      mermaidVersion: "13.0.0",
      elkLayout: true,
    });
    await plugin.loadSettings();
    expect(plugin.settings.preferredRenderer).toBe("mermaid");
    expect(plugin.settings.mermaidVersion).toBe("13.0.0");
    expect(plugin.settings.elkLayout).toBe(true);

    stubLoadData(plugin, {
      preferredRenderer: "nonsense",
      mermaidVersion: "./local/mermaid.mjs",
      elkLayout: "yes",
    });
    await plugin.loadSettings();
    expect(plugin.settings.preferredRenderer).toBe("system");
    expect(plugin.settings.mermaidVersion).toBe("latest");
    expect(plugin.settings.elkLayout).toBe(false);
  });

  it("migrates legacy settings values", async () => {
    const plugin = makePlugin();
    stubLoadData(plugin, { preferredRenderer: "beautiful", mermaidModuleUrl: "13.0.0" });
    await plugin.loadSettings();
    expect(plugin.settings.preferredRenderer).toBe("system");
    expect(plugin.settings.mermaidVersion).toBe("13.0.0");

    stubLoadData(plugin, { preferredRenderer: "elk" });
    await plugin.loadSettings();
    expect(plugin.settings.preferredRenderer).toBe("mermaid");
  });

  it("persists the choice and drops per-block overrides so blocks re-adopt it", async () => {
    const plugin = makePlugin();
    const source = "flowchart TD\n  A --> B";
    const saveData = vi.fn().mockResolvedValue(undefined);
    stubSaveData(plugin, saveData);
    (plugin as unknown as { app: unknown }).app = { workspace: workspaceStub() };

    plugin.setMode(source, "system");
    plugin.settings.preferredRenderer = "pele";
    await plugin.saveSettings({ resetMode: true });

    expect(saveData).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredRenderer: "pele",
        mermaidVersion: "latest",
        elkLayout: false,
      }),
    );
    expect(plugin.getMode(source)).toBe("pele");
  });
});

describe("Obsidian with host Pele", () => {
  const flow = "flowchart LR\n A --> B";

  async function start(preferredRenderer = "pele", settings: Record<string, unknown> = {}) {
    vi.spyOn(obsidian, "requireApiVersion").mockReturnValue(true);
    const host = {
      supports: (source: string) => source.startsWith("flowchart"),
      render: vi.fn((_source: string, _options: { linkSchemes: string[] }) => ({
        svg: '<svg id="host-pele"></svg>',
      })),
    };
    vi.stubGlobal("pele", host);
    const plugin = new BetterMermaidPlugin(
      { workspace: { containerEl: document.createElement("div") } } as never,
      {} as never,
    );
    Object.assign(plugin, {
      loadData: () => Promise.resolve({ preferredRenderer, ...settings }),
      addSettingTab: vi.fn(),
    });
    const register = vi.spyOn(plugin, "registerView");
    await plugin.onload();
    return { plugin, host, view: () => register.mock.calls[0][1]({} as never) as DiagramView };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("maps the stored Pele preference to System and preserves note links on both surfaces", async () => {
    const { plugin, host } = await start();
    const reading = document.createElement("div");
    await route(plugin, flow, reading);
    const live = plugin.renderWidget(flow);
    await flush();
    for (const el of [reading, live]) {
      expect(el.querySelector(".abm-view-system #host-pele")).not.toBeNull();
      expect(Array.from(el.querySelectorAll("option"), (option) => option.textContent)).toEqual([
        "System (Pele)",
        "Mermaid.js",
        "All",
        "Source",
      ]);
    }
    expect(host.render.mock.calls[0][1].linkSchemes).toContain("obsidian");
    expect(plugin.settings.preferredRenderer).toBe("system");
    expect(Object.keys(plugin.rendererOptions)).toEqual(["system", "mermaid"]);
    expect(renderPele).not.toHaveBeenCalled();
  });

  it("offers a Mermaid.js-only declaration without an All option", async () => {
    const { plugin, host } = await start("system");
    const source = '%% sample\nrailroad-ebnf-beta\nrule = "x";';
    const modes = allowedModes(source, host.supports);
    expect(modes).toEqual(["mermaid", "source"]);
    expect(plugin.getMode(source)).toBe("mermaid");
    expect(allowedModes("zenuml", host.supports)).toEqual(["system", "source"]);
  });

  it("rebuilds saved All panes with the engines offered by the current host", async () => {
    stubRemote(remoteEngine('<svg id="pane-mermaid"></svg>'));
    const { view } = await start();
    const pane = view();
    await pane.setState(
      { source: flow, mode: "all", renderers: ["pele", "system"] },
      { history: false },
    );
    expect(pane.getState()).toEqual({
      source: flow,
      mode: "all",
      renderers: ["system", "mermaid"],
    });
    expect(pane.contentEl.querySelector(".abm-diagram-part-system #host-pele")).not.toBeNull();
    expect(
      pane.contentEl.querySelector(".abm-diagram-part-mermaid svg#pane-mermaid"),
    ).not.toBeNull();
    await pane.setState({ source: flow, mode: "system" }, { history: false });
    expect(pane.contentEl.querySelectorAll(".abm-diagram-part")).toHaveLength(1);
    expect(pane.contentEl.querySelector(".abm-diagram-part-system svg")).not.toBeNull();
  });
});

// --- Settings tab ---------------------------------------------------------------

describe("BetterMermaidSettingTab", () => {
  function makeTab() {
    const plugin = makePlugin();
    plugin.settings.preferredRenderer = "system";
    const tab = new BetterMermaidSettingTab({} as never, plugin);
    return { plugin, tab };
  }

  it("groups the declarative controls under Rendering, Sizing, and Appearance", () => {
    const { tab } = makeTab();
    const definitions = tab.getSettingDefinitions();
    const groups = definitions.filter((item) => "type" in item && item.type === "group");
    expect(groups.map((group) => ("heading" in group ? group.heading : undefined))).toEqual([
      "Rendering",
      "Sizing",
      "Appearance",
    ]);
    const keys = groups.flatMap((group) =>
      ("items" in group ? (group.items ?? []) : []).flatMap((item) =>
        "control" in item && item.control ? [item.control.key] : [],
      ),
    );
    expect(keys).toEqual([
      "preferredRenderer",
      "mermaidVersion",
      "elkLayout",
      "maxDiagramHeight",
      "defaultZoom",
      "borderStyle",
      "borderColor",
      "backgroundStyle",
      "backgroundColor",
    ]);
  });

  it("writes through version and ELK control values and ignores invalid input", async () => {
    const { plugin, tab } = makeTab();
    const saveData = vi.fn().mockResolvedValue(undefined);
    stubSaveData(plugin, saveData);
    (plugin as unknown as { app: unknown }).app = { workspace: workspaceStub() };

    expect(tab.getControlValue("mermaidVersion")).toBe("latest");
    expect(tab.getControlValue("elkLayout")).toBe(false);
    await tab.setControlValue("mermaidVersion", " 13.0.0 ");
    expect(plugin.settings.mermaidVersion).toBe("13.0.0");
    await tab.setControlValue("elkLayout", true);
    expect(plugin.settings.elkLayout).toBe(true);
    expect(saveData).toHaveBeenCalledTimes(2);

    await tab.setControlValue("mermaidVersion", "./local.mjs");
    expect(plugin.settings.mermaidVersion).toBe("13.0.0");
  });

  it("renders section headings in the imperative fallback", () => {
    const { tab } = makeTab();
    const legacyTab = tab as unknown as { display(): void };
    legacyTab.display();
    const headings = Array.from(tab.containerEl.querySelectorAll("h3"), (node) => node.textContent);
    expect(headings).toEqual(["Rendering", "Sizing", "Appearance"]);
  });
});

// --- Open in new window ---------------------------------------------------------

describe("toolbar open button", () => {
  const SOURCE = "flowchart TD\n  A --> B";

  function mountWithOpen(
    initial: ViewMode = DEFAULT_MODE,
    modes: ViewMode[] = SUPPORTED_MODES,
  ) {
    const host = document.createElement("div");
    const openDiagram = vi.fn();
    const mode = modeHolder(initial);
    const { container } = mountMermaidBlock({
      host,
      source: SOURCE,
      modes,
      getMode: mode.getMode,
      setMode: mode.setMode,
      renderers: { pele: vi.fn(), system: vi.fn(), mermaid: vi.fn() },
      openDiagram,
    });
    const button = container.querySelector<HTMLButtonElement>(".abm-toolbar-open");
    return { container, openDiagram, button };
  }

  it("is absent when no openDiagram callback is given", () => {
    const host = document.createElement("div");
    mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: () => "system",
      setMode: vi.fn(),
      renderers: { system: vi.fn(), mermaid: vi.fn() },
    });
    expect(host.querySelector(".abm-toolbar-open")).toBeNull();
  });

  it("sits after the mode picker with an icon and an accessible label", () => {
    const { container, button } = mountWithOpen();
    expect(button).not.toBeNull();
    expect(button!.getAttribute("aria-label")).toBe("Open in new window");
    expect(button!.dataset.icon).toBe("maximize-2");
    expect(button!.dataset.mode).toBeUndefined();
    const bar = container.querySelector(".abm-toolbar")!;
    expect(bar.firstElementChild?.classList.contains("abm-mode-select")).toBe(true);
    const windowGroup = container.querySelector(".abm-toolbar-window")!;
    expect(windowGroup.children).toHaveLength(1);
    expect(windowGroup.firstElementChild).toBe(button);
  });

  it.each([
    ["mermaid", "mermaid"],
    ["all", "all"],
    ["system", "system"],
  ] as const)("in %s mode opens the %s view", (mode, expected) => {
    const { openDiagram, button } = mountWithOpen(mode);
    button!.click();
    expect(openDiagram).toHaveBeenCalledWith(expected);
  });

  it("follows mode switches made after mounting", () => {
    const { container, openDiagram, button } = mountWithOpen();
    chooseMode(container, "mermaid");
    button!.click();
    expect(openDiagram).toHaveBeenCalledWith("mermaid");
  });

  it("does nothing in Source mode", () => {
    const { openDiagram, button } = mountWithOpen("source");
    button!.click();
    expect(openDiagram).not.toHaveBeenCalled();
  });

  it("prevents mousedown default (cursor must not enter the fence)", () => {
    const { button } = mountWithOpen();
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});

// --- Inline zoom ---------------------------------------------------------------

describe("toolbar zoom button", () => {
  const SOURCE = "flowchart TD\n  A --> B";

  function mountWithZoom(initial: InlineZoom = "fit", maxHeight = 0) {
    const host = document.createElement("div");
    let current: InlineZoom = initial;
    const setZoom = vi.fn((zoom: InlineZoom) => {
      current = zoom;
    });
    const { container } = mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: () => "system",
      setMode: vi.fn(),
      renderers: { system: vi.fn(), mermaid: vi.fn() },
      zoom: { get: () => current, set: setZoom, maxHeight },
    });
    return {
      container,
      setZoom,
      button: container.querySelector<HTMLButtonElement>(".abm-toolbar-zoom"),
    };
  }

  it("starts in the configured mode", () => {
    const { container, button } = mountWithZoom("contain");
    expect(container.dataset.zoom).toBe("contain");
    expect(button!.textContent).toBe("Contain");
  });

  it("cycles Fit → Contain and stores each choice", () => {
    const { container, button, setZoom } = mountWithZoom();
    expect(container.dataset.zoom).toBe("fit");
    button!.click();
    expect(setZoom).toHaveBeenLastCalledWith("contain");
    expect(container.dataset.zoom).toBe("contain");
    expect(button!.textContent).toBe("Contain");
    button!.click();
    expect(setZoom).toHaveBeenLastCalledWith("fit");
    expect(container.dataset.zoom).toBe("fit");
    expect(button!.textContent).toBe("Fit width");
  });

  it("caps the height only when a limit is configured", () => {
    expect(mountWithZoom("fit", 480).container.style.getPropertyValue("--abm-max-h")).toBe("480px");
    expect(mountWithZoom("fit", 0).container.style.getPropertyValue("--abm-max-h")).toBe("none");
  });

  it("is absent when no zoom options are given", () => {
    const host = document.createElement("div");
    mountMermaidBlock({
      host,
      source: SOURCE,
      modes: SUPPORTED_MODES,
      getMode: () => "system",
      setMode: vi.fn(),
      renderers: { system: vi.fn(), mermaid: vi.fn() },
    });
    expect(host.querySelector(".abm-toolbar-zoom")).toBeNull();
    expect(host.querySelector<HTMLElement>(".abm-block")!.dataset.zoom).toBeUndefined();
  });
});

describe("plugin.openDiagram", () => {
  const SOURCE = "flowchart TD\n  A --> B";
  const platform = obsidian.Platform as { isDesktopApp: boolean };

  function pluginWithWorkspace() {
    const leaf = { setViewState: vi.fn(() => Promise.resolve()) };
    const workspace = {
      openPopoutLeaf: vi.fn(() => leaf),
      getLeaf: vi.fn(() => leaf),
    };
    const plugin = new BetterMermaidPlugin({ workspace } as never, {} as never);
    return { plugin, leaf, workspace };
  }

  afterEach(() => {
    platform.isDesktopApp = true;
  });

  it("on desktop opens a pop-out window holding the source and mode", async () => {
    const { plugin, leaf, workspace } = pluginWithWorkspace();
    await plugin.openDiagram(SOURCE, "system");

    expect(workspace.openPopoutLeaf).toHaveBeenCalledTimes(1);
    expect(workspace.getLeaf).not.toHaveBeenCalled();
    expect(leaf.setViewState).toHaveBeenCalledWith({
      type: DIAGRAM_VIEW_TYPE,
      active: true,
      state: { source: SOURCE, mode: "system" },
    });
  });

  it("on mobile (no pop-out windows) opens a new tab instead", async () => {
    platform.isDesktopApp = false;
    const { plugin, workspace } = pluginWithWorkspace();
    await plugin.openDiagram(SOURCE, "mermaid");

    expect(workspace.openPopoutLeaf).not.toHaveBeenCalled();
    expect(workspace.getLeaf).toHaveBeenCalledWith("tab");
  });

  it("is wired to the Reading View and Live Preview toolbars", async () => {
    __setMermaidRender(async () => ({ svg: "<svg>x</svg>" }));
    const plugin = makePlugin();
    const open = vi.spyOn(plugin, "openDiagram").mockResolvedValue();

    const el = document.createElement("div");
    await route(plugin, SOURCE, el);
    el.querySelector<HTMLElement>(".abm-toolbar-open")!.click();
    expect(open).toHaveBeenLastCalledWith(SOURCE, "system");

    const host = plugin.renderWidget("gantt\n  title G");
    await flush();
    host.querySelector<HTMLElement>(".abm-toolbar-open")!.click();
    expect(open).toHaveBeenLastCalledWith("gantt\n  title G", "system");
  });
});

describe("renderDiagramInto", () => {
  it("dispatches to the chosen engine", async () => {
    const engine = stubRemote(remoteEngine('<svg id="pop-m"></svg>'));
    renderPele.mockReturnValue({ svg: '<svg id="pop-p">x</svg>' });
    __setMermaidRender(async () => ({ svg: '<svg id="pop-s">x</svg>' }));
    const plugin = makePlugin();

    const a = document.createElement("div");
    await plugin.renderDiagramInto(a, "flowchart TD", "pele");
    expect(a.querySelector(".abm-pele svg#pop-p")).not.toBeNull();

    const b = document.createElement("div");
    await plugin.renderDiagramInto(b, "flowchart TD", "system");
    expect(b.querySelector("svg#pop-s")).not.toBeNull();

    const c = document.createElement("div");
    await plugin.renderDiagramInto(c, "flowchart TD", "mermaid");
    expect(engine.render).toHaveBeenCalledTimes(1);
    expect(c.querySelector("svg#pop-m")).not.toBeNull();
  });
});
