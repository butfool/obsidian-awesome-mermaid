# Awesome Mermaid

English | [中文](README_CN.md)

See how the same Mermaid diagram looks in Obsidian's System renderer, Mermaid.js from the CDN, and Pele, right inside your note. Use the dropdown on a diagram to switch renderers, or choose **All** to compare their layouts in a vertical stack. Your note keeps a single `mermaid` block.

| Obsidian version | Available renderers |
| --- | --- |
| 1.15 and later | **System (Pele)** from Obsidian and **Mermaid.js** loaded from the CDN |
| 1.4 to 1.14 | The plugin’s bundled **Pele**, **System** for Obsidian’s built-in Mermaid, and **Mermaid.js** loaded from the CDN |

Reading View and Live Preview share the same toolbar. Open a diagram or a stacked comparison in a pop-out window to pan, zoom, or double-click to fit. On mobile, the viewer opens in a new tab.

## Toolbar modes

Move the pointer over a diagram (or tab into it) and its controls fade in as two blocks: the renderer picker and the zoom toggle share the top-right corner, while the copy buttons stack vertically in the bottom-right, with the pop-out button alone beneath them. The eye button above the picker collapses every other control, leaving only itself; click it again to bring them back, and the choice is remembered for that diagram until the note is reopened. Everything fades again 700 ms after the pointer stops moving, and stays up while a control has focus. In narrow panes both blocks join the flow above the diagram, the copies lying in a row.

| Option | Shows |
|--------|-------|
| **System** | The current Obsidian renderer, labeled **System (Pele)** on Obsidian 1.15+ |
| **Mermaid.js** | Mermaid.js loaded at runtime from the CDN — `latest` by default, or the version you configure |
| **Pele** | Bundled Pele 1.13.0 on older Obsidian versions, including Mermaid palette variables such as `pie1` for pie slices |
| **All** | Stacked output when at least two rendering options support this type |
| **Source** | The raw fence |

Your choice is remembered for the session, keyed by the fence source. **Source** is always available, so you can always get back to the text.

## Settings sections

Settings are grouped into three sections under **Settings → Community Plugins → Awesome Mermaid**:

| Section | Settings |
| --- | --- |
| **Rendering** | Default renderer, Mermaid.js version, ELK layout |
| **Sizing** | Max diagram height, Default zoom |
| **Appearance** | Border, Border colour, Background, Background colour |

## Choosing a default renderer

**Settings → Awesome Mermaid → Rendering → Default renderer.** New blocks start in the chosen renderer; the toolbar still overrides it per block. Changing the setting clears per-block choices and re-renders open views immediately. The default is **System**.

When the preferred renderer does not support a type, the plugin chooses System if available, then another supported renderer, including Mermaid.js when its diagram type is supported.

## Mermaid.js version and ELK

**Rendering → Mermaid.js version** accepts `latest` (the default), a published version such as `13.0.0`, or an `http(s)` URL to a self-hosted `mermaid.esm.min.mjs` entry. Versions and `latest` resolve to jsDelivr; the plugin fetches the entry at runtime and loads the sibling chunks from the same CDN base. Local file paths are not supported — serve a self-hosted build over HTTP if you need one.

The fetched entry is rewritten before it runs: relative chunk specifiers become absolute against that URL, and `import.meta.url` is replaced by it. That lets Mermaid derive its CDN base inside Obsidian, where the entry itself is imported from a `blob:` URL. Mermaid 13 layout packages such as `layout-grid` are registered automatically for compatible versions.

**Rendering → ELK layout** is a separate toggle. When enabled, Mermaid.js renders flowcharts, class diagrams, state diagrams, ER diagrams, and requirement diagrams with the ELK layout; other diagram types keep their normal layout. The ELK layout package is fetched from the CDN for the configured Mermaid major version. If that package cannot be loaded or registered, the diagram shows a render error instead of silently falling back to the default layout.

System and Pele work without a network connection. Mermaid.js needs the configured CDN or a reachable self-hosted URL.

## Sizing tall diagrams

**Settings → Awesome Mermaid → Sizing → Max diagram height** caps how tall an inline diagram gets, in pixels; `0` keeps it unlimited. When the diagram exceeds the cap, dragging with the left button pans it (a grab cursor appears once it overflows); the wheel keeps scrolling the note — the diagram never swallows it. The open-in-new-window button still gives you the full pan/zoom viewer.

**Sizing → Default zoom** picks how a diagram fills that space, and the toolbar button cycles the same two modes per block:

| Mode | Behaviour |
| --- | --- |
| **Fit width** | Fills the note width, height follows the aspect ratio (default) |
| **Contain** | Scaled down so the whole diagram fits inside the height cap; never enlarged |

**Contain** only differs from **Fit width** once **Max diagram height** is above 0: both never enlarge a diagram, and without a cap there is nothing to shrink into.

## Borders

**Settings → Awesome Mermaid → Appearance → Border** frames every diagram with a border treatment; it applies to all blocks at once and repaints open views without re-rendering:

| Style | Look |
| --- | --- |
| **None** | No frame (default) |
| **Hairline** | 1px outline |
| **Dashed** | 1px dashed outline |
| **Double** | 3px double outline |
| **Accent bar** | 3px accent stripe on the left edge |
| **Glow** | Accent outline with a soft accent halo |

**Border colour** appears for every style except **None**. It starts at the style's own theme colour — accent for **Accent bar** and **Glow**, the theme border colour otherwise — and stores the exact value once you pick one.

A border only draws strokes, never a fill: the panel behind the diagram belongs to the **Background** setting, so the two combine freely. Every style except **None** adds padding around the diagram, so the hover toolbar never covers the chart.

## Backgrounds

**Appearance → Background** paints a backdrop behind every diagram, combined freely with any border:

| Style | Look |
| --- | --- |
| **None** | Transparent, the note background shows through (default) |
| **Dots** | Dot pattern in the theme's border colour |
| **Grid** | 20px grid in the theme's border colour |
| **Solid colour** | Flat fill |

**Background colour** appears only for **Solid colour**. It opens at your theme's secondary background, so the picker starts from what the diagram already shows; once you pick a colour, that exact value is stored. Backdrops add the same padding as borders.

## Copying a diagram

The hover toolbar carries three copy buttons:

| Button | Puts on the clipboard |
| --- | --- |
| **Copy source** | The fence exactly as written |
| **Copy as SVG** | The rendered diagram as a vector image (`image/svg+xml`, plus the markup as text) |
| **Copy as PNG** | The rendered diagram rasterised at 2× the larger of its own size and its displayed size (`image/png`) |

The icon briefly turns into a tick when the copy lands, and into a warning when it fails — for example **Copy as SVG/PNG** while the block shows the source view, since there is nothing rendered to take a picture of. PNG keeps the diagram's transparent background, so it sits on whatever you paste it into.

## Supported diagram types

| Type | Keyword | Pele | Mermaid.js |
|------|---------|:----:|:---------:|
| Flowchart | `flowchart` / `graph` | ✅ | ✅ |
| Flowchart (ELK) | `flowchart-elk` | ✅ | ✅ |
| Sequence | `sequenceDiagram` | ✅ | ✅ |
| State | `stateDiagram` / `stateDiagram-v2` | ✅ | ✅ |
| Class | `classDiagram` / `classDiagram-v2` | ✅ | ✅ |
| ER | `erDiagram` | ✅ | ✅ |
| XY chart | `xychart` / `xychart-beta` | ✅ | ✅ |
| Gantt | `gantt` | ✅ | ✅ |
| Pie | `pie` | ✅ | ✅ |
| Mindmap | `mindmap` | ✅ | ✅ |
| Timeline | `timeline` | ✅ | ✅ |
| User journey | `journey` | ✅ | ✅ |
| Git graph | `gitGraph` | ✅ | ✅ |
| Quadrant | `quadrantChart` | ✅ | ✅ |
| Sankey | `sankey-beta` | ✅ | ✅ |
| Block | `block-beta` | ✅ | ✅ |
| Architecture | `architecture-beta` | ✅ | ✅ |
| Kanban | `kanban` | ✅ | ✅ |
| Radar | `radar-beta` | ✅ | ✅ |
| Treemap | `treemap-beta` | ✅ | ✅ |
| C4 | `C4Context` / `C4Container` / … | ✅ | ✅ |
| Packet | `packet-beta` | ✅ | ✅ |
| Requirement | `requirementDiagram` | ✅ | ✅ |

System (Pele) follows the installed host's capabilities. Mermaid.js supports the declarations shipped with the configured Mermaid version; the table lists the types this plugin recognizes for its renderer picker.

## Installation

### Manual (recommended until it is listed in the store)

1. Download `main.js`, `manifest.json`, `styles.css` from the [releases page](https://github.com/butfool/obsidian-awesome-mermaid/releases)
2. Copy them to `<vault>/.obsidian/plugins/awesome-mermaid/`
3. Reload Obsidian and enable **Awesome Mermaid** in Settings → Community Plugins

### Community Plugin Store

After the plugin is listed, open Obsidian Settings → Community Plugins → Browse, search for **Awesome Mermaid**, and click Install.

## Compatibility

- Minimum Obsidian version: **1.4.0**
- Pele links: `click A "obsidian://..."` is allowed, so node links can open vault notes. `javascript:` and other unsafe schemes are dropped by pele itself

## Development

```bash
npm install
npm run dev      # watch mode
npm run build    # production build
npm run test     # unit tests
npm run lint     # obsidianmd eslint rules
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for architecture details and the double-render root cause analysis.

## License

[MIT](LICENSE)
