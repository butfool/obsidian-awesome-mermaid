# Awesome Mermaid

[English](README.md) | 中文

在 Obsidian 笔记里，用 Obsidian 的 System 渲染器、从 CDN 获取的 Mermaid.js 和 Pele 渲染同一张图。点开图上的下拉框就能切换样式，也可以选 **All** 上下对照各个引擎的布局，笔记里只需保留一个 `mermaid` 代码块。

| Obsidian 版本 | 可选渲染器 |
| --- | --- |
| 1.15 及以上 | **System (Pele)**（Obsidian 内置）、**Mermaid.js**（从 CDN 获取） |
| 1.4 至 1.14 | 插件自带的 **Pele**、**System**（Obsidian 内置的 Mermaid）、**Mermaid.js**（从 CDN 获取） |

阅读视图和实时预览使用相同的工具栏。可以将单图或 All 对比视图弹出到独立窗口，使用滚轮或触控板缩放、拖动平移、双击适应窗口。移动端在新标签页打开。

## 工具栏模式

鼠标移到图上或按 Tab 聚焦后，控件分成两块淡入：渲染引擎下拉框与缩放按钮并排在右上角；三个复制按钮在右下角竖排成一组，弹窗按钮单独排在它们下方。下拉框上方的眼睛按钮可收起其余所有控件，只留它自己；再点一次恢复，该选择在当前会话内按图记住。指针停下 700 毫秒后两块一起淡出，焦点落在控件上时保持显示。窄分栏里两块都进入文档流、排在图的上方，复制按钮改为横排。

| 选项 | 显示内容 |
|------|---------|
| **System** | 当前 Obsidian 的引擎；1.15 起标为 **System (Pele)** |
| **Mermaid.js** | 运行时从 CDN 加载的 Mermaid.js，默认 `latest`，也可指定版本 |
| **Pele** | 较旧的 Obsidian 使用插件自带的 Pele 1.13.0，可用 Mermaid 的调色板变量指定颜色，例如用 `pie1` 设置饼图第一块的颜色 |
| **All** | 当前类型有两种以上可用渲染方式时，将结果上下叠放 |
| **Source** | 原始代码 |

选择按代码块源码在会话内记忆。**Source** 始终可用，随时可以回到原文。

## 设置分节

设置项在 **设置 → 第三方插件 → Awesome Mermaid** 下分为三节：

| 分节 | 设置项 |
| --- | --- |
| **Rendering** | 默认渲染器、Mermaid.js 版本、ELK 布局 |
| **Sizing** | 最大图表高度、默认缩放 |
| **Appearance** | 边框、边框颜色、背景、背景颜色 |

## 选择默认渲染器

**设置 → Awesome Mermaid → Rendering → 默认渲染器。** 新建的块以所选渲染器开局，工具栏仍可逐块覆盖。修改设置会清空逐块选择并立即重绘已打开的视图。默认是 **System**。

所选引擎不支持该类型时，优先使用支持它的 System，再选其他可用引擎；Mermaid.js 支持该类型时也会作为可选项。

## Mermaid.js 版本与 ELK

**Rendering → Mermaid.js 版本** 可填 `latest`（默认）、已发布的版本号（如 `13.0.0`），或 `mermaid.esm.min.mjs` 的 `http(s)` 地址，方便用镜像或自建服务。版本号与 `latest` 会展开为 jsDelivr 地址；插件在运行时抓取入口，并从同一个 CDN 基地址加载兄弟 chunk。不支持本地文件路径——需要用本地构建时请先用 HTTP 提供。

抓到的入口会先被改写再执行：相对 chunk 说明符按该地址补成绝对 URL，`import.meta.url` 也替换成该地址。Obsidian 里入口只能从 `blob:` 导入，Mermaid 又靠 `import.meta.url` 推导 CDN 基地址，改写正是为此。兼容的 Mermaid 13 版本还会自动注册 `layout-grid` 等布局包。

**Rendering → ELK 布局** 是独立开关。开启后，Mermaid.js 渲染流程图、类图、状态图、ER 图和需求图时使用 ELK 布局，其他图表类型保持原有布局。ELK 布局包按所配置的 Mermaid 主版本从 CDN 获取；如果该包加载或注册失败，图表会显示渲染错误，而不是静默退回默认布局。

System 与 Pele 无需联网；Mermaid.js 需要能访问所配置的 CDN 或自建地址。

## 限制图的高度

**设置 → Awesome Mermaid → Sizing → 最大图表高度** 限制笔记内每张图的最大高度，单位为像素；填 `0` 表示不限制。超过上限时按住左键拖动即可平移（内容溢出后才显示抓手光标）；滚轮始终滚动笔记本身，不会被图拦截。需要整图的缩放视图时，仍可点工具栏的放大按钮在独立窗口中查看。

**Sizing → 默认缩放** 决定图如何填充这块空间，工具栏上的按钮可以逐块循环切换同样的两种模式：

| 模式 | 行为 |
| --- | --- |
| **适应宽度** | 宽度铺满笔记，高度按比例（默认） |
| **完整显示** | 缩小到整图落在高度上限内，不会放大 |

**完整显示** 只有在 **最大图表高度** 大于 0 时才与 **适应宽度** 不同：两者都不会放大图表，没有上限也就没有需要缩小的空间。

## 边框

**设置 → Awesome Mermaid → Appearance → 边框** 给每张图套上一种边框样式；改动对所有块立即生效，已打开的视图原地重绘，不重新渲染图表：

| 样式 | 效果 |
| --- | --- |
| **无** | 不加边框（默认） |
| **细线** | 1px 实线描边 |
| **虚线** | 1px 虚线描边 |
| **双线** | 3px 双线描边 |
| **强调条** | 左侧 3px 强调色竖条 |
| **光晕** | 强调色描边 + 柔和外发光 |

**边框颜色** 除 **无** 以外都会出现。它一上来是当前样式的主题色——**强调条** 与 **光晕** 取强调色，其余取主题边框色；选定颜色后就把该色值存下来。

边框只画线条，从不填色：图表背后的底色归 **背景** 设置管，两者可以自由组合。除 **无** 以外，每种样式都会在图表周围留出内边距，悬停工具栏因此不会压住图。

## 背景

**Appearance → 背景** 给每张图铺一层底，可与任意边框自由组合：

| 样式 | 效果 |
| --- | --- |
| **无** | 透明，露出笔记背景（默认） |
| **点阵** | 以主题边框色绘制的点阵 |
| **网格** | 20px 网格，同样取主题边框色 |
| **纯色** | 单一填色 |

**背景颜色** 只在选 **纯色** 时出现。它一上来就是当前主题的次级背景色，所见即所得；一旦选了颜色，就把那个色值存下来。背景样式与边框一样会在图表周围留出内边距。

## 复制图表

悬停工具栏上有三个复制按钮：

| 按钮 | 复制到剪贴板的内容 |
| --- | --- |
| **复制源码** | 代码块原文 |
| **复制为 SVG** | 渲染后的矢量图（`image/svg+xml`，同时附上标记文本） |
| **复制为 PNG** | 渲染后按「图自身尺寸」与「屏幕显示尺寸」中较大者取 2 倍栅格化（`image/png`） |

复制成功时图标会短暂变成对勾，失败则变成警告三角——例如当前停在源码视图时点 **复制为 SVG/PNG**，此时没有已渲染的图可取。PNG 保留透明背景，贴到哪里就透出哪里的底色。

## 支持的图表类型

| 类型 | 关键词 | Pele | Mermaid.js |
|------|--------|:----:|:---------:|
| 流程图 | `flowchart` / `graph` | ✅ | ✅ |
| 流程图（ELK） | `flowchart-elk` | ✅ | ✅ |
| 时序图 | `sequenceDiagram` | ✅ | ✅ |
| 状态图 | `stateDiagram` / `stateDiagram-v2` | ✅ | ✅ |
| 类图 | `classDiagram` / `classDiagram-v2` | ✅ | ✅ |
| ER 图 | `erDiagram` | ✅ | ✅ |
| XY 图表 | `xychart` / `xychart-beta` | ✅ | ✅ |
| 甘特图 | `gantt` | ✅ | ✅ |
| 饼图 | `pie` | ✅ | ✅ |
| 思维导图 | `mindmap` | ✅ | ✅ |
| 时间线 | `timeline` | ✅ | ✅ |
| 用户旅程 | `journey` | ✅ | ✅ |
| Git 图 | `gitGraph` | ✅ | ✅ |
| 四象限 | `quadrantChart` | ✅ | ✅ |
| 桑基图 | `sankey-beta` | ✅ | ✅ |
| 块图 | `block-beta` | ✅ | ✅ |
| 架构图 | `architecture-beta` | ✅ | ✅ |
| 看板 | `kanban` | ✅ | ✅ |
| 雷达图 | `radar-beta` | ✅ | ✅ |
| 矩形树图 | `treemap-beta` | ✅ | ✅ |
| C4 | `C4Context` / `C4Container` / … | ✅ | ✅ |
| 数据包 | `packet-beta` | ✅ | ✅ |
| 需求图 | `requirementDiagram` | ✅ | ✅ |

System (Pele) 按宿主能力显示；Mermaid.js 支持的类型范围取决于所配置的 Mermaid 版本，表中列出本插件渲染器选择器认可的常见类型。

## 安装

### 手动安装（上架前推荐）

1. 从 [Releases 页面](https://github.com/butfool/obsidian-awesome-mermaid/releases) 下载 `main.js`、`manifest.json`、`styles.css`
2. 复制到 `<vault>/.obsidian/plugins/awesome-mermaid/`
3. 重新加载 Obsidian，在设置 → 第三方插件中启用 **Awesome Mermaid**

### 社区插件商店

上架后，打开 Obsidian 设置 → 第三方插件 → 浏览，搜索 **Awesome Mermaid**，点击安装即可。

## 兼容性

- 最低 Obsidian 版本：**1.4.0**
- Pele 链接：放行了 `click A "obsidian://..."`，节点链接可以打开 vault 内笔记；`javascript:` 等不安全 scheme 由 pele 自身过滤

## 开发

```bash
npm install
npm run dev      # 监听模式
npm run build    # 生产构建
npm run test     # 单元测试
npm run lint     # obsidianmd eslint 规范
```

详细架构说明和双重渲染问题根因分析见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 许可证

[MIT](LICENSE)
