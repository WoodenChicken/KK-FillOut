# KK-FillOut 技术栈与创新点全景解析

> 本文基于对 `D:\hg\program\KK-FillOut` 仓库源码、清单、模型元数据、训练脚本与测试文件的完整通读整理。
> 项目定位：**本地简历库 + 网页表单自动填充** 的 Chrome / Edge 浏览器扩展（Manifest V3），核心理念是 **数据 100% 本地、零远程请求、离线可用**。

---

## 1. 项目定位与核心原则

KK-FillOut（中文名「智能填表助手 / 填表小精灵」）解决的是国内网申场景下**简历信息重复录入**的问题：

- 用户在 Side Panel 中导入或编辑一份结构化简历（PDF / DOC / DOCX / JSON / MD / TXT）；
- 在任意网申页面按 `Ctrl+Shift+B` 唤起悬浮球，自动识别页面表单字段并匹配简历数据；
- 支持「逐字段手动填入当前聚焦输入框」和「一键填充高置信度字段」两种交互；
- 对组件库自绘、DOM 提取不到标签的表单，提供「截图 + 本地 OCR + 几何分配」的视觉识别兜底；
- 内置端侧字段分类模型，并支持用本地真实样本离线再训练。

四条贯穿全项目的原则：

| 原则 | 具体体现 |
|---|---|
| **本地优先** | 简历存 `chrome.storage.local`，样本存扩展域 IndexedDB，进度存标签页 `sessionStorage`，无任何云端账号或服务端 |
| **零远程请求** | 所有第三方库、模型、语言包均打包进 `extension/vendor` 与 `extension/models`；唯一 `fetch` 指向 `chrome-extension://` 本地资源 |
| **通用引擎 + 站点适配** | 规则/ML 通用识别引擎覆盖大部分表单，站点差异用 `adapters.js` 声明式扩展 |
| **可解释、可兜底** | 规则置信度分档 + 候选字段 + 来源标记（rules / model+rules / section-routed / memory / adapter / OCR）；模型缺失自动退回纯规则 |

---

## 2. 技术栈总览

### 2.1 扩展底座

| 技术 / API | 用途 |
|---|---|
| **Manifest V3**（`minimum_chrome_version: 114`） | 扩展清单、权限、内容脚本、Side Panel、Service Worker |
| `chrome.storage.local` | 简历、设置、修正记忆、悬浮球位置 |
| `chrome.scripting` | 扩展重载后按需重新注入内容脚本；按需注入本地 TFJS 与推理桥 |
| `chrome.sidePanel` | 简历编辑器侧边栏（不支持的浏览器降级为新标签页打开） |
| `chrome.webNavigation.onHistoryStateUpdated` | 监听 SPA 路由切换（北森/Moka 分步表单）并触发重扫 |
| `chrome.contextMenus` | 右键菜单：显示/隐藏悬浮球、打开简历编辑器、一键填充本页 |
| `chrome.commands` | 全局快捷键 `Ctrl+Shift+B` / `Cmd+Shift+B` |
| `chrome.offscreen` | 后台离屏文档执行本地 OCR（MV3 Service Worker 无 DOM 能力） |
| `chrome.tabs.captureVisibleTab` | 截取当前视口用于视觉识别 |
| `chrome.runtime.getContexts` / IndexedDB | 离屏文档存在性检查；扩展域样本库 `fillout-local` |
| **Closed Shadow DOM** | 悬浮球与角标高亮层隔离宿主页面样式，避免污染站点 CSS |
| `MutationObserver` | 监听动态表单 DOM/显隐变化，驱动防抖重扫 |
| `CustomEvent` 事件总线 | 内容脚本总控与悬浮球 UI 解耦通信 |

### 2.2 前端与脚本层

- **纯原生 JavaScript**（ES5 风格 IIFE 模块 + 局部 `async/await`），**无框架、无构建、无打包器**，内容脚本按 manifest 顺序直接注入。
- **原生 HTML / CSS**：Side Panel 编辑器、Offscreen OCR 页、训练可视化 Dashboard。
- **Canvas 2D API**：OCR 截图等比缩放、训练面板的柱状图/折线图绘制。
- **DOM 能力**：`DOMParser` 解析 DOCX XML；`DecompressionStream('deflate-raw')` 解压 ZIP；`document.execCommand('insertText')` 写入富文本；`getComputedStyle` / `getBoundingClientRect` 做可见性与几何计算。

### 2.3 数据存储分层

| 存储 | Key / DB | 内容 | 设计考量 |
|---|---|---|---|
| `chrome.storage.local` | `resume` | 标准化简历 JSON | 扩展隔离域，页面脚本不可读 |
| `chrome.storage.local` | `settings` | 阈值、高亮开关、ML 开关、跳过已有内容、拟人化速度等 | 内容脚本与侧栏共享 |
| `chrome.storage.local` | `corrections` | 本地修正记忆（host + 上下文 + 控件签名 → 字段 key） | 上限 2000 条，超出淘汰最旧至 1500 条 |
| `chrome.storage.local` | `ballPos` | 悬浮球位置 | 拖拽后持久化 |
| 扩展域 IndexedDB | `fillout-local` / `samples` | 用户确认/修正产生的训练样本 | 不经过页面域存储 |
| 标签页 `sessionStorage` | `fillout:sequence:v1` | 单段经历按组推进的段序进度 | 仅保存简历内容哈希指纹，**不把简历原文写入网页可读存储** |

### 2.4 文档解析

| 技术 | 用途 |
|---|---|
| **pdf.js 3.11**（vendored） | 提取 PDF 文本层；按 y 坐标 3pt 容差聚成行，按 x 间距补空格/分隔符 |
| **零依赖手写 ZIP 解析 + `DecompressionStream`** | 读取 DOCX 的 EOCD、中央目录、local header，解压 `word/document.xml` |
| **`DOMParser`（XML）** | 提取 DOCX 段落与表格（表格单元格以 ` \| ` 连接） |
| **UTF-16LE 游程启发式** | `.doc` 老格式 best-effort 文本提取 |
| **Markdown 清洗 + 正则/分节启发式** | 将纯文本抽取为教育、实习、工作、项目、家庭、证书、荣誉、技能等结构化字段 |

### 2.5 OCR（视觉识别）

| 技术 | 用途 |
|---|---|
| **Tesseract.js（vendored，LSTM）** | 离屏本地 OCR，中英文语言包 `chi_sim + eng` |
| `tesseract-core-simd-lstm.wasm.js` | 仅加载 LSTM SIMD 核心，减小启动开销 |
| PSM 11（Sparse text） | 针对散布在控件旁的短标签文本，优于默认整页版面分析 |
| `workerBlobURL: false` + 扩展 URL 绝对路径 | 兼容 MV3 CSP（禁止 blob Worker） |
| Canvas 等比缩小（最大宽 1600px） | 高分屏截图先降采样，OCR 提速且精度基本无损 |
| 纯函数几何分配器 `ocr-assign.js` | OCR 行框 → 邻近表单控件标签，支持离线单测 |

### 2.6 端侧机器学习与训练工具链

| 技术 | 用途 |
|---|---|
| **TensorFlow.js 3.18**（浏览器 vendored，`vendor/tf.min.js`） | 页面 ISOLATED 世界按需注入，CPU 后端离线推理 |
| **@tensorflow/tfjs ^4.22.0**（Node） | 训练脚本与可视化面板后端 |
| 特征工程 | 中文 char-bigram + ASCII 词 multi-hot + 控件类型 one-hot（6 类） |
| 模型结构 | `Input → Dense(128, relu) → Dropout(0.15) → Dense(N, softmax)` |
| 训练配置 | Adam（lr=0.005）、categoricalCrossentropy、30 epochs、batch 64、验证集 15%、固定随机种子 42 |
| 语料 | 合成语料（由 `matcher.DICT` 模板加前缀/后缀/噪声/section 上下文/站点字段名风格生成）+ 真实 JSONL 样本 |
| 模型导出 | `model.json` + `weights.bin`（约 1 MB）+ `meta.json`（词表与标签） |
| Node 训练脚本 | `ml/train/*`：配置、语料、清洗、特征、建模、评估、训练核心库、CLI |
| 训练可视化面板 | Node 原生 `http` 服务 + **SSE（Server-Sent Events）** 实时推送训练阶段与逐 epoch 指标；前端原生 JS + Canvas 绘图 |
| 语料管理 | JSONL 持久化、SHA-256 revision 乐观锁、临时文件 + 原子 `rename`、严格整批导入校验、去重 |

### 2.7 测试与工程化

| 技术 | 用途 |
|---|---|
| `test/harness.html` + `fixtures/mock-form.html` | 模拟 ATS 表单（45 控件）端到端冒烟：扫描→匹配→填充断言（README 记录 46/46 通过） |
| **Node + jsdom + `node:test`** | 单元/回归测试：分段匹配、section 消歧、日期区间、地区级联、Layui/TDesign 控件、MutationObserver 重扫、连续段序与家庭成员 |
| `ml/dashboard/corpus-management.test.js` | 语料管理 API 测试（版本冲突、原子写、导入校验等） |
| `test/ocr-smoke.html` | 离线资源与 Tesseract 配置冒烟 |
| `scripts/gen-icons.js` | 零依赖手写 PNG 编码生成扩展图标 |
| Git / MIT License | 版本管理与开源许可 |

---

## 3. 系统架构与数据流

```
┌──────────────────────────── Side Panel（简历编辑器） ────────────────────────────┐
│ panel.html/js：分组表单 / 文件导入(PDF·DOC·DOCX·JSON·MD·TXT) / 导出 / JSON 直编      │
│         设置（阈值·ML·高亮·速度·逐字符） / 样本导出 / 清除全部数据                    │
└───────────────┬───────────────────────────────┬────────────────────────────────┘
                │ chrome.storage.local           │ FO.parser.parseFile()
                ▼                               ▼
┌──────────────────────────── Service Worker（后台中枢） ───────────────────────────┐
│ 快捷键/工具栏/右键菜单 · SPA 路由监听 · Side Panel 打开 · 内容脚本自愈重注入            │
│ 样本写入 IndexedDB · 按需注入 TFJS · OCR 编排(captureVisibleTab + offscreen)        │
└──────┬──────────────────────┬──────────────────────────┬─────────────────────────┘
       │ 消息                  │ 注入                     │ 离屏
       ▼                      ▼                          ▼
┌──────────────────┐  ┌────────────────────┐  ┌───────────────────────────────┐
│ content.js 总控    │  │ tf.min.js+tf-bridge│  │ offscreen/ocr.html/js          │
│ 扫描→匹配→填充     │  │ 本地模型推理        │  │ Tesseract.js 本地 chi_sim+eng   │
└──┬────┬────┬─────┘  └────────────────────┘  └──────────────┬────────────────┘
   │    │    │                                               │ OCR 行+bbox
   │    │    └──────────────── 截图 dataURL ◄────────────────┤
   │    │                                                    ▼
   │    │               ocr-assign.js 几何分配 → signals.ocrText → 重跑匹配
   │    ▼
   │  matcher.js（规则→特异度→类型→上下文→家庭/他人保护→section 消歧→ML 融合→分段）
   ▼
┌──────────────────────────── 页面 DOM / 组件库表单 ─────────────────────────────────┐
│ scanner.js 描述控件 → filler.js 写入（原生 setter / 事件 / 下拉 / 级联 / 异步 combo）  │
│ floatball.js + highlight.js：Closed Shadow DOM UI · 手动填写 · 一键填充 · 角标确认     │
└──────────────────────────────────────────────────────────────────────────────────┘
```

**核心运行链路**：

1. **录入**：Side Panel 拖入简历文件 → `parser/parse.js` 按扩展名分发 → `extractor.js` 分节抽取 → `normalizeResume` → 自动存入 `chrome.storage.local`。
2. **唤起**：快捷键 / 工具栏 / 右键菜单 → Service Worker → 内容脚本 `toggleBall()`（命令与键盘双路径 300ms 去抖）→ 扫描当前页面。
3. **识别**：`scanner.scan()` → `matcher.matchAll()`（可为每个控件附上 ML 预测）→ 修正记忆覆盖 → `finalizeMatches()` 重跑家庭路由与分段 → `fillSequence.apply()` 应用单段序推进。
4. **填充**：悬浮球显示全量标准字段（含自定义与多段），用户聚焦页面输入框后点「填写」，或点「一键填充」按拟人化串行队列写入高置信度字段。
5. **反馈学习**：用户确认/手动填写 → 写一条训练样本到 IndexedDB + 写一条控件级修正记忆；可导出 JSONL → `ml/train` 再训练 → 替换 `extension/models` → 重载扩展生效。

---

## 4. 核心模块职责与实现亮点

| 模块 | 文件 | 关键职责与亮点 |
|---|---|---|
| 共享 Schema | `utils/schema.js` | 无依赖全局对象 `FO`；10 组字段（基本信息、家庭、教育、实习、工作、项目、证书、奖惩、技能、自定义）；数组组/特殊 skills 结构；多段计数；自定义字段动态识别；默认设置与阈值；可被 content/panel/parser/train 共用 |
| 行政区划 | `utils/regions.js` | GB/T 2260 省级编码 + 地级市；直辖市第二级为区县；名称容错解析与简称匹配 |
| 扫描器 | `content/scanner.js` | 覆盖 input/textarea/select/radio/checkbox/contenteditable/combobox；可见性过滤；多层标签提取（label for、包裹 label、aria-labelledby、aria-label、12 层前置兄弟、表格表头/左侧单元格、表单容器 label 类、行内短文本兜底）；data-* 信号；选项文本；上下文区块标题；行键生成；识别 antd/Element/Phoenix/Layui/TDesign 等自绘控件 |
| 匹配引擎 | `content/matcher.js` | 75 组同义词词典（覆盖 74 个 schema 字段 + `work.description`）；多信号加权；特异度仲裁；控件类型提示；组上下文；教育摘要隔离；家庭结构证据路由；他人字段保护；section 消歧；ML 融合；日期区间成组识别；日期对补全；LCA 结构分段 + 次序回退；家庭固定亲属按关系定段 |
| 填充引擎 | `content/filler.js` | 原生 setter 绕过 React valueTracker；框架事件派发；日期格式化；值别名映射；select 文本/value/包含匹配；radio/checkbox 组匹配（含无名组容器）；contenteditable；antd/Element/Layui/TDesign/Phoenix 等 combobox 异步操作；虚拟列表滚动查找；省市区级联与异步重试；日期年/月子控件预检与填写；撤销栈 |
| 连续段序 | `content/fill-sequence.js` | 单段页面按业务组记录已填次数；重扫不推进、失败不消耗；用简历内容哈希判断切换简历后重置；sessionStorage 只存指纹；支持重置 |
| 拟人化 | `content/humanize.js` | fast/normal/slow 三档节奏；字段间随机停顿 + 周期性长停顿；随机坐标悬停事件；逐字符 `keydown → beforeinput → input → keyup` 模拟；明确声明 `isTrusted=false` 的能力边界 |
| 视觉识别几何分配 | `content/ocr-assign.js` | 纯函数；同行左侧（垂直中心 ±10px、行尾在控件左缘左侧且 <60% 视口宽）或正上方（48px 内、水平重叠 ≥40%）；剔除与控件矩形相交的 OCR 行（值/按钮文字）；图像像素按 `viewportW/imgW` 缩放，天然兼容 DPR 与缩放 |
| 悬浮球 UI | `content/floatball.js` | Closed Shadow DOM；拖拽 + 位置持久化；全量字段列表（每组可折叠、保留折叠状态）；每行「填写」按钮；本页/待确认/视觉标签；一键填充、跳过已有内容、清空、编辑简历、视觉识别、收集表单诊断；进度条与 Toast；OCR 忙碌态防重复 |
| 高亮角标 | `content/highlight.js` | 默认关闭；绿/橙/灰三档；固定定位 + rAF 跟随滚动/缩放；待确认弹窗列出多段候选值；Esc 关闭 |
| 总控 | `content/content.js` | 装载 storage；修正记忆；ML 懒加载；扫描防重入与 1.2s 最小重扫间隔；渲染结果签名对比避免重建面板；一键填充取消令牌；聚焦追踪（focusin + mousedown + activeElement 兜底）；手动填写即记录样本与修正；OCR 结果应用；防重扫风暴 MutationObserver；SPA/存储变更响应；`__FO_DEBUG__` 诊断口 |
| 站点适配器 | `content/adapters.js` | 7 个适配器：北森、Moka、智联招聘、BOSS 直聘、光大银行网申、智联企业网申 Phoenix、Phoenix 海外校招；统一钩子 `match/getFields/resolveKey/fillField/transformValue/expandAddButtons`；通用 `DIRECT_KEY_MAP` 直查表 |
| 后台中枢 | `background/service-worker.js` | 命令/菜单/路由/消息路由；内容脚本失联自愈（ping → 清理旧 UI → 重新注入 manifest 脚本）；样本 IndexedDB；OCR 全流程编排；ML 注入；清除全部本地数据 |
| 简历解析 | `parser/parse.js`、`docx.js`、`extractor.js` | 多格式分发；PDF 行聚类；零依赖 DOCX；老 DOC 兜底；Markdown 清洗；分节标题识别与逐节解析；无标题简历兜底；最终 `normalizeResume` 保证结构合法 |
| 端侧推理桥 | `ml/tf-bridge.js` | 与训练侧完全一致的特征构建（词表 + 6 类控件类型）；`loadLayersModel` 本地加载；CPU 后端；单控件同步预测返回 `{key, score}` |
| 训练与面板 | `ml/train/*`、`ml/dashboard/*` | 可复现训练流水线；合成 + 真实语料；五步清洗；词表/稀疏特征；逐 epoch 指标；验证集评估（含每类统计与最差类别）；SSE 实时进度；语料 CRUD 与版本/冲突/原子写；训练中禁止改语料 |

---

## 5. 创新点详解

### 5.1 端侧全离线架构与隐私工程

- **零外发**：插件本体不发起任何业务网络请求；第三方库（pdf.js、TensorFlow.js、Tesseract.js 及语言包、模型权重）全部随扩展打包。唯一的 `fetch` 是 HEAD 探测 `chrome-extension://.../models/model.json` 是否存在。
- **存储隔离**：简历与样本不进入页面域存储；`sessionStorage` 中的填写进度只写简历内容的 32 位非加密哈希指纹与长度（避免把简历内容暴露给招聘页面脚本）。
- **可控清理**：Side Panel 提供「清除全部本地数据」，同时清空 `chrome.storage.local` 与扩展域 IndexedDB。
- **MV3 合规细节**：Tesseract worker 使用 `workerBlobURL: false` 与扩展绝对 URL；模型文件通过 `web_accessible_resources` 暴露；离屏文档以 `DOM_SCRAPING` 理由创建。

### 5.2 多信号加权 + 可解释的规则匹配流水线

匹配并非简单的标签模糊匹配，而是一条可解释的多阶段打分流水线：

1. **多信号提取**：标签文本、placeholder、`aria-label`、`name`、`id`、`data-*`、`optionsText`、OCR 文本、上下文文本，各自带权重（如 label 1.0、placeholder 0.92、dataAttrs/OCR 0.9、name 0.85、ariaLabel 0.82、id 0.78、options 0.7、context 0.5）。
2. **匹配强度**：中文按全等 1.0 / 前缀 0.95 / 包含 0.8；ASCII 按单词边界正则，避免 `name` 误吞 `companyname`。
3. **特异度仲裁**：同一控件命中多个模式时，更长的模式得分 +0.08，较短者 ×0.62（例如「紧急联系人电话」胜过裸「电话」）。
4. **类型提示**：`tel`/`email`/`number`/`date` 输入类型加分；`optionsText` 中的「男/女」「中共党员/共青团员」「本科/硕士/博士」「汉族/少数民族」等强特征直接抬升对应字段。
5. **组上下文**：从控件所在语义容器提取区块标题（h1-h6、legend、caption、组件 label、容器直接文本、前兄弟元素），同组 +0.15、跨组 ×0.85。
6. **领域保护规则**：教育摘要字段（最高学历/全日制等）抑制 `education.*` 数组字段避免抢占分段；他人字段（推荐人/紧急联系人等）压低本人字段防止错填。
7. **Section 消歧**：用 `SEMANTIC_SIBLINGS` 语义簇（姓名/电话/单位/职务/学历）把跨组裸标签路由到区块所属组（如家庭区里的「姓名」→ `family.name`），组特有词（如「申请人姓名」）不参与路由。
8. **ML 融合**：`max(规则分, 模型概率×0.95)`，两者都 >0.3 时再加 0.06；无规则命中且模型概率 ≥0.5 时新建候选。
9. **分档**：默认 ≥0.85 自动、0.5~0.85 待确认、<0.5 仅标记，阈值可在设置页调整。
10. **可追溯**：每个结果保留 `source`（rules / model+rules / section-routed / memory / adapter / family-context / date-range）和 Top-3 候选字段。

### 5.3 家庭成员与多段经历的「结构证据」消歧

国内网申里「姓名 / 电话 / 工作单位 / 职务」是基本信息、家庭成员、实习、工作共用的裸标签，仅靠文字无法裁决。项目为此设计了一整套结构证据推理：

- **家庭成员判定**：以亲属称谓（父亲/母亲/配偶…）为最强证据；「称谓」次之；「关系 + 单位/职务」或「姓名 + 关系」组合为典型成员行；紧急联系人/推荐人/担保人优先排除；表格表头含「关系/称谓」且含「单位/职务/工作」时整表判定为家庭表。
- **行边界控制**：从控件向上找最近的、含 ≥2 个控件的容器（上限 16 个控件），遇到含身份证/邮箱/移动电话等本人档案特征的公共容器即停止，避免把本人字段误判为家庭成员。
- **固定亲属取值**：从控件标签或所在行/卡片的静态文本识别「父亲/母亲/配偶/儿子/女儿」，按 `relation` 字段定位简历中的对应成员，而不是按数组顺序硬填；`cloneNode` 后剔除 select/input 再取文本，避免把用户已选值或下拉选项当成亲属证据。
- **同行证据共享**：只把家庭证据在同一行键（`rowKey`）内共享，不扩散到其他行。
- **多段经历分段**：先求同一业务组所有控件的**最低公共祖先（LCA）**，LCA 之下的直接子节点即一段；结构可信条件为「切出 ≥2 段、不超过简历段数、且段数少于控件数」；不可信时退回「同一字段第 n 次出现 → 第 n 段」。
- **单段分步页面推进**：当页面一次只显示一段经历时，按业务组记录成功填写次数，下一次一键填充自动推进到下一段；失败与重扫不消耗段号，刷新或同站分步切换保留进度（`sessionStorage`），切换简历自动重置；支持「重置段序」。

### 5.4 年/月下拉日期区间的成组识别与原子写入

针对 Moka/北森等把「起止时间」拆成「年下拉 + 月下拉」（最多 4 个子控件）的实现：

- 通过 placeholder（年/月/日/天）或 select 选项特征识别日期子控件；
- 先按显式日期容器（`month-range`、`date-range`、`date_info` 等）聚类，再按同一行连续子控件聚类（上限 4）；
- 清洗「年/月/日」词后从行标签/区块上下文推断字段；年份 ≥2 或子控件数 ≥3 判定为区间，前一半为 start、后一半为 end；
- 支持同一行「至今」复选框；
- **预检后整组写入**：任一子控件找不到可写选项就整组放弃（半填日期比不填更糟）；单值日期共用同一字段；
- 完整识别日期对（同一行两个日期控件）并补全 start/end。

### 5.5 面向现代前端框架与组件库的填充引擎

- **React/Vue 兼容**：通过 `HTMLInputElement.prototype.value` 的原生 setter 赋值，绕过 React 受控组件 `valueTracker`，再派发冒泡的 `input` / `change` / `blur` / `focusout` 事件。
- **异步 combobox 协议**：`打开 → 轮询等面板（60ms 间隔）→ 写入搜索词过滤 → 点选匹配项 → 校验落值 → 失败按 Escape 并换内层热区重试`。面板根节点按 Layui `.layui-form-select dl`、`aria-controls`、antd/Element/TDesign/Phoenix/Vant/Nut 等类名、`role=listbox/option/treeitem` 逐级定位；选项支持树节点标题与虚拟列表滚动查找（最多 10 跳，结束后回顶）。
- **多库适配**：识别 antd/Element/TDesign/Layui/Phoenix 的只读输入框式选择器与日期控件；antd 无 `name` 的 Radio/Checkbox 按 `role=radiogroup` / `ant-radio-group` 等容器分组；TDesign 只读输入提供直接写值兜底。
- **语义值别名**：性别、婚姻状况、学历、学习形式、健康状况、政治面貌等中文值映射到英文/数字/近义词（如 `本科 ↔ bachelor/学士`、`男 ↔ male/m/1`），下拉文本与 value 双向匹配，支持模糊匹配并提示「接近匹配，请核对」。
- **行政区划级联**：自动发现同一容器中的省/市/区三个 select，逐级点选；市级选项异步加载时 400ms×3 重试；直辖市把「市」下拉直接映射到区县；支持完整地址、简称、去后缀别名。
- **富文本**：`contenteditable` 优先 `selectAll + insertText`，失败回退 `textContent` + `InputEvent`。
- **日期语义**：按控件类型/placeholder/标签自动选择 `YYYY-MM-DD`、`YYYY-MM`、`YYYY年MM月DD日`、`YYYY/MM/DD`；组件日期选择器仅提供年月时自动补 `-01` 并标记 `fuzzy` 提示核对；输入后派发 Enter 提交（适配 antd DatePicker）。
- **可撤销**：所有写入记录到撤销栈（上限 500），「清空」按逆序恢复并触发事件；一键填充带取消令牌，重新填充/清空可作废进行中的异步队列。

### 5.6 视觉识别（OCR）兜底通道

当表单由组件库自绘、DOM 无 `<label>` 或标签结构无法提取时：

1. 内容脚本先隐藏悬浮球与角标（避免自家 UI 入镜），并 `chrome.tabs.captureVisibleTab` 截图；
2. Service Worker 创建/复用 Offscreen 文档，Tesseract.js 本地识别 `chi_sim+eng`；
3. 截图超过 1600px 宽先等比缩小；PSM 11 稀疏文本模式；过滤置信度 <35 的噪声；
4. 输出行文本 + 像素级 bbox；按 `viewportW / imgW` 转为 CSS 像素；
5. 几何分配器把每行分给「同行左侧」或「正上方」最近的控件，剔除与任何控件矩形相交的行；
6. 结果写入 `ctrl.signals.ocrText`（权重 0.9）后重跑完整匹配流程，面板用紫色「视觉」标签标识来源；
7. 识别完成后自动展开悬浮球面板，汇总本页字段数、命中数与视觉识别贡献数。

### 5.7 端侧 ML 融合与本地数据闭环

- **轻量模型**：约 1 MB 权重、CPU 毫秒级推理、首屏 <200ms；模型文件不存在时自动退回纯规则，不阻塞主流程。
- **特征设计**：中文 char-bigram + ASCII 词（当前模型词表 1947 维）+ 6 个控件类型 one-hot；输入拼接 label、placeholder、name、id、ariaLabel、dataAttrs、section 上下文文本，使模型也能学到 section 消歧。
- **训练语料自举**：从 `matcher.DICT` 模板批量合成，叠加「请输入您的 / 必填* / （选填）」等前后缀、随机数字噪声、站点风格 ASCII 字段名（`applicantX`、`job_x`、`x_field`、`input-x` 等）、section 标题拼接，以及中文字段名两两组合。
- **真实样本闭环**：每一次用户手动填写/确认/修正都会记录控件信号与用户选定的真实 key；面板可导出 JSONL；支持与合成语料合并训练、确定性打乱切分、验证集准确率与逐类评估。
- **训练可视化面板**：Node 原生 HTTP 服务，SSE 推送 corpus → cleaning → features → model → training → eval → export 全流程事件与逐 epoch 指标；Canvas 绘制分布图与训练曲线；支持中途停止。
- **语料工程化**：真实语料编辑/删除/搜索/筛选/分页/复制新增/导入导出；导入逐行校验（长度 2~200、合法标签、格式错误给出行号），存在错误行时整批拒绝；保存使用 SHA-256 revision 乐观锁防并发覆盖、临时文件 + 原子 rename；训练中返回 409 禁止改语料。

### 5.8 零依赖简历解析流水线

- **PDF**：按 y 坐标 3pt 容差归行、按 x 坐标排序拼接；间距 >12 插入 `|`、>1 补空格；几乎无文本层（去空白 <40 字符）时抛出 `SCANNED_PDF` 引导用户走 OCR/粘贴文本。
- **DOCX**：不依赖 `jszip`，手写 ZIP EOCD 回溯（最多 64KB+22）、中央目录遍历、local header 解析，使用浏览器原生 `DecompressionStream('deflate-raw')` 解压 `word/document.xml`；`DOMParser` 分别提取表格行（`w:tbl/w:tr/w:tc`）与普通段落，避免重复。
- **老 DOC**：UTF-16LE 游程扫描，保留中文、ASCII 与常见标点，连续 ≥4 字符成段；有效文本过短时提示转换格式。
- **字段抽取**：分节标题（≤14 字）识别 9 类分组 + 自我评价；正则提取手机号、邮箱、身份证号（含校验位 X）、日期区间（年/月/日、至今）、性别、身高体重、政治面貌、籍贯、现居、民族、婚姻、求职意向、期望薪资、到岗时间、住址、紧急联系人等；每节按日期行/空行切块，再按标签与形态特征解析；无标题简历有 `parseLoose` 兜底；最终统一走 `normalizeResume`。
- **MD/TXT**：剥离 front-matter、代码块、图片、链接、标题/引用/列表/表格标记后进入同一抽取器。

### 5.9 以「手动逐项填写」为主交互的 UX 设计

- 网申页面默认**不绘制任何角标**，保持页面干净；角标可在设置中开启。
- 悬浮球面板列出**全部标准字段**（含多段每条和自定义字段），而不是仅列出已命中字段；每行含值预览、「填写」按钮、本页/待确认/视觉标签。
- 核心交互：用户先点击网页输入框，再点字段右侧「填写」→ 填入当前聚焦输入框。聚焦追踪采用 `focusin` + `mousedown` + `document.activeElement` 三路兜底，兼容程序化聚焦与 React 重渲染。
- 手动填写时以**用户选择的字段 key** 作为训练标签与修正记忆，而不是引擎原先的猜测，避免把错误映射学习成正确样本。
- 支持「跳过已有内容」（默认开启）：自动跳过已手工填写的控件（占位选项不算有值），并区分「上一次自动写入的同一值」以便单段页面连续推进。
- 一键填充按拟人化队列串行执行，实时展示进度与最终统计（成功/跳过/待确认/缺值/接近匹配/推进段号/已填完组）。
- 细节：面板折叠状态跨重扫保留；渲染结果签名（key + 段号 + 置信档 + OCR 标记 + 段序快照）未变化时不重建列表，避免打断点击/滚动；`Esc` 关闭；位置拖拽持久化；扩展重载后工具按钮仍能自愈（ping 失败 → 清理旧宿主 → 重新注入内容脚本）。

### 5.10 动态表单监听与「重扫风暴」抑制

- 同时监听 DOM 插入与 `style/class/hidden` 属性显隐变化，但只把**真正与显隐相关的 class/style**视为变化：忽略 `active/selected/open/layui-form-selected` 等组件库高频装饰类，避免下拉动画触发重扫循环。
- 仅当新增节点本身或后代包含表单控件，或显隐切换暴露/隐藏的表单控件存在时才重扫。
- 扫描防重入 + 1.2s 最小间隔 + 600/700ms 防抖；拟人化填充期间挂起自动重扫，填充结束后补一次。
- `webNavigation.onHistoryStateUpdated` 覆盖 SPA 分步表单路由切换；`chrome.storage.onChanged` 监听简历变化，立即作废进行中的填充并重置段序。

### 5.11 拟人化填充节奏（含能力边界说明）

- 三档速度配置（fast / normal / slow），控制字段间随机间隔、每 N 个字段插入一次长停顿、逐字符输入间隔。
- 写入前滚入视野（仅当控件不在视口安全区时）并派发带随机坐标抖动的 `mouseover/mouseenter/mousemove`。
- 可选逐字符输入：`focus → keydown → beforeinput → 原生 setter 写累积值并派发 input → keyup → 末尾 change`。
- 代码注释明确诚实边界：内容脚本派发的事件 `isTrusted` 恒为 `false`，仅能改善节奏与事件序列特征；可信事件只能由 `chrome.debugger + CDP` 派发，当前未使用。

### 5.12 本地修正记忆与在线纠错闭环

- 修正键 = `host + 上下文文本 + 控件签名`（name/id/label/placeholder 归一化拼接，限长 160）。
- 重扫后优先应用修正记忆，并给「规则/ML 未命中但被用户修正过」的控件补一条 `score=1` 的匹配，使一键填充也能覆盖。
- 修正记忆生效后重新执行家庭路由与分段（`finalizeMatches`），避免旧的本人字段映射压过亲属证据。
- 记忆容量上限 2000，超限按时间戳淘汰至 1500，持久化在 `chrome.storage.local`。

### 5.13 站点适配器与运行时自定义字段

- 通用引擎覆盖主体，适配器只处理站点私有属性与特殊控件，接口清晰（匹配、字段直查、key 解析、自定义填充、值变换、展开折叠块）。
- 已实现：北森（`data-field-name/data-v-alias/data-automation-id` 直查 + Vue 日期）、Moka（`data-field-name` + 自动点击「添加教育经历/工作经历/项目经历/证书」展开多段）、智联、BOSS（contenteditable）、光大银行网申（字段 id 末尾 `item_11_2` 等硬映射）、智联企业网申 Phoenix（无 name/id 的 phoenix-select 标签识别）、Phoenix 海外校招（英文姓名 first/last 拆分）。
- 自定义字段：用户可在任意组或全局添加自定义 key/value；匹配时把字段名动态注册进 `DICT` 作为关键词，使通用引擎也能匹配站点专属问题（如「是否愿意出差」），同时修正记忆也支持 `custom.*`。

### 5.14 可观测性与诊断能力

- 悬浮球「收集表单」可导出当前页所有控件的 tag/type/name/id/placeholder/aria-label/附近标签/选项/radio 组/HTML 片段 JSON，一键复制，便于快速定位识别失败原因。
- `window.__FO_DEBUG__` 只读诊断口输出：是否可见、扫描中、命中数、Top-10 key+分值、设置快照、简历是否为空、当前适配器、段序进度。
- 悬浮球显示本页控件总数、命中数与命中率；每个字段显示来源标签与置信档。

---

## 6. 数据模型（Schema 设计）

`utils/schema.js` 是唯一数据契约：

- **对象组（单例）**：`basicInfo`（28 个字段，含民族、政治面貌、婚姻、期望薪资、到岗时间等国内网申扩展字段）。
- **数组组（多段）**：`family`（5）、`education`（9）、`internship`（7）、`work`（7）、`project`（7）、`certificate`（4）、`honor`（4）。
- **特殊结构**：`skills = { items: [{name, level, ...custom}], selfAssessment }`。
- **全局自定义组**：`custom = { [字段名]: 值 }`。
- **通用能力**：`emptyResume()`、`normalizeResume()`（宽松输入兜底、保留自定义字段、过滤空段）、`getResumeValue/setResumeValue`、`segmentCount`、`customKeysOf`、`fieldDef/groupDef`、`isArrayKey`、`badgeLabel`、`valuePreview`。
- **设置项**：`highlight=false`、`autoFillThreshold=0.85`、`confirmThreshold=0.5`、`mlEnabled=true`、`ballVisible=true`、`skipFilled=true`、`fillSpeed='normal'`、`humanTyping=false`。

模型标签与 schema 对齐：当前 `models/meta.json` 含 **74 个标签**、**1947 维词表**；权重文件 `weights.bin` 约 **1014 KB**。

---

## 7. 隐私与安全设计

1. **数据最小暴露**：简历仅在扩展页面（Side Panel）与内容脚本隔离世界中流转；页面主世界读不到 `chrome.storage.local` 内容；训练样本不写页面存储。
2. **无远程代码与无外发**：CSP 为 MV3 默认严格策略；无 CDN、无远程字体/脚本/模型；OCR 与推理全部本地。
3. **UI 隔离**：悬浮球与角标使用 Closed Shadow DOM，样式内联，不读取/修改宿主页面全局样式；`all:initial` 隔离继承。
4. **最小权限说明**：声明 `host_permissions: <all_urls>` 以支持任意网申站点；权限列表为 `storage/scripting/sidePanel/webNavigation/contextMenus/offscreen`（无 `tabs` 之外敏感权限、无 `debugger`）。
5. **可清除**：一键清空 storage 与 IndexedDB 样本；卸载前可先执行。
6. **训练数据边界**：导出 JSONL 仅含控件信号文本、上下文与字段标签，不含简历具体值；用户手动填写时样本标签取用户选择的 key。

---

## 8. 测试与质量保障

| 测试入口 | 覆盖内容 |
|---|---|
| `test/harness.html`（配合 `test/fixtures/mock-form.html`） | 模拟北森/Moka 混合风格 ATS 表单（45 控件）端到端：25 项字段映射、双段教育分段、42 项自动填充、日期格式化（ISO/中文年月）、省市级联（含异步城市加载）、contenteditable、OCR 标签几何分配、combobox 识别、antd Form.Item 深层标签、antd 无 name Radio 容器分组、组件日期选择器年月自动补日；README 记录 **46/46 通过** |
| `test/segment-assign.test.js` | 两段工作/家庭/项目分段、结构不可用时的次序回退、裸标签「单位」归属 |
| `test/section-disambiguate.test.js` | 家庭区/基本信息区裸标签消歧、申请人姓名不被路由、家庭电话等 |
| `test/date-range.test.js` | 年/月下拉日期区间成组识别与结果索引不错位 |
| `test/region-select.test.js` | 完整地址命中省市简称选项、级联填充 |
| `test/regression-mockform.test.js` | 模拟表单关键字段匹配回归 |
| `test/layui-widget.test.js`、`test/tdesign-widget.test.js` | Layui/TDesign 只读选择器与日期控件识别/填充 |
| `test/observer-rescan.test.js` | 装饰性 class 变化不触发重扫风暴；结果未变不重建面板 |
| `scripts/fill-regression.test.js` | jsdom + `node:test`：家庭行共享亲属证据、按固定亲属取值、单段连续填写、失败不消耗段号、重扫不推进、切换简历重置、跳过已有内容等 |
| `ml/dashboard/corpus-management.test.js` | 语料 API：校验长度与标签、去重、整批拒绝、revision 冲突、原子保存 |
| `test/ocr-smoke.html` | OCR 离线资源路径、MV3 Worker 配置、识别输出验证 |

测试设计特点：

- 内容脚本被拆成 `schema / matcher / scanner / ocr-assign / filler / humanize / ...` 等可独立加载的 IIFE 模块，可在无扩展环境（Node/jsdom 或 iframe harness）复用；
- 几何分配、日期解析、分段算法等尽量写成纯函数或最小 DOM 桩驱动，便于离线断言；
- 冒烟 harness 按与 manifest 相同的脚本顺序加载，贴近真实注入环境。

---

## 9. 已知限制与实现备注

### 9.1 项目自述限制

- 扫描型 PDF（无文本层）不自动 OCR 解析，提示用户转文本或使用 `.txt`；视觉识别的 OCR 仅用于页面表单标签，不用于简历 PDF。
- `.doc` 老格式仅 best-effort，建议转 `.docx`/`.pdf`。
- 区县级行政区划数据仅覆盖四个直辖市，其余可按 `utils/regions.js` 同格式扩充。
- BOSS 直聘网页端投递入口有限（以 App 为主），适配器主要覆盖聊天式 contenteditable。
- 视觉识别只覆盖当前视口（滚动后需重新识别）；纯图片/Canvas 渲染的表单可识别标签但无法定位 DOM 控件；OCR 结果作为补充信号参与同一置信度分档。
- 拟人化只能改善节奏/事件序列，无法伪造 `isTrusted=true`。

### 9.2 通读源码发现的文档-实现差异

| 项 | README 描述 | 实际源码 |
|---|---|---|
| 字段分类类别数 | 「67 类字段分类器」 | `extension/models/meta.json` 实际为 **74 个标签**、词表 1947 项（权重约 1014 KB）；训练脚本按 `schema + DICT` 动态取类，后续加字段会自动变化 |
| 站点适配器数量 | 「五站点适配器 / 五家适配器」 | `adapters.js` 实际有 **7 个**：beisen、moka、zhilian、boss、cebbank、zhiye(Phoenix)、phoenix 海外 |
| `work.description` | schema 的 work 字段含离职原因但无工作描述 | `matcher.DICT` 中定义了 `work.description`，但 `schema.work.fields` 未包含 `description`，因此该 key 不会出现在模型标签与标准表单字段中（可能为遗留或待补字段） |
| 模型体积 | 「weights ~0.9MB」 | 实际约 1.0 MB，仍远小于 README 的 <2MB 约束 |

> 以上差异不影响主流程运行，但建议在后续版本中同步 README 与 schema，避免使用/二次开发时产生误解。

---

## 10. 总结

KK-FillOut 是一个**工程密度很高、边界意识很强**的端侧浏览器扩展项目，其技术价值集中在：

1. **纯原生、零构建、全离线**的 MV3 扩展架构，把 pdf.js、TFJS、Tesseract.js 与模型完整内嵌，通过 Chrome 多上下文能力（Content Script / Service Worker / Offscreen / Side Panel / IndexedDB）协同完成复杂任务；
2. **可解释的规则 + 结构推理 + ML 融合**三级识别体系：多信号加权、特异度仲裁、section 消歧、家庭结构证据、LCA 分段、日期区间成组，远超普通「关键词匹配填表」；
3. **面向真实国内网申生态**的适配深度：React/Vue 受控组件、antd/Element/TDesign/Layui/Phoenix 自绘控件、虚拟列表、异步省市县、年/月下拉、多段经历与分步表单；
4. **OCR 视觉兜底 + 几何标签分配**的跨模态方案，补足纯 DOM 识别的盲区；
5. **本地数据闭环**：修正记忆、样本采集、离线训练、可视化面板与语料版本管理，形成「使用 → 纠错 → 再训练 → 提升」的可持续演进链路；
6. **用户可控的交互与隐私设计**：手填优先、无角标污染、跳过已填、撤销、段序重置、一键清空、无外发请求。

整体而言，该项目在「本地隐私」「表单识别鲁棒性」「组件库兼容」「离线 ML 工程化」四个方向均有明确且扎实的创新实现，是一份完成度高、可维护性和可扩展性都较好的端侧 AI 应用范例。
