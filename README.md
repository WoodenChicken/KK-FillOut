# 卡卡网申-智能填表助手 (KK-FillOut)

**本地简历库 + 网页表单自动填充** 的 Chrome/Edge 浏览器扩展（Manifest V3）。

核心原则：**数据 100% 本地存储、不上云、不收集简历内容**。插件只做字段识别与 DOM 填充，不做招聘推荐，代码中不存在任何远程请求。

```
FillOut/
├─ extension/                 # 插件本体（Chrome「加载已解压的扩展程序」直接指向这里）
│  ├─ manifest.json           # MV3 配置：快捷键 Ctrl+Shift+B、Side Panel、内容脚本
│  ├─ background/
│  │  └─ service-worker.js    # 快捷键/工具栏/右键菜单/SPA路由通知/SidePanel/样本IndexedDB/按需注入TFJS
│  ├─ content/
│  │  ├─ content.js           # 总控：装载简历→适配器→扫描→匹配→填充→悬浮球（含聚焦追踪+手动填写+视觉识别）
│  │  ├─ scanner.js           # DOM 扫描：input/textarea/select/radio/checkbox/contenteditable/combobox + 标签提取
│  │  ├─ ocr-assign.js        # 视觉识别几何分配：OCR 行文本 → 邻近控件标签（纯函数可测试）
│  │  ├─ matcher.js           # 打分引擎：同义词词典→特异度仲裁→类型提示→组上下文→ML融合→分档
│  │  ├─ filler.js            # 填充引擎：原生setter(React/Vue兼容)/select匹配/combobox/日期格式化/级联/撤销
│  │  ├─ highlight.js         # 命中描边+编号角标（默认关闭，设置页可开启）
│  │  ├─ floatball.js         # 「填表小精灵」悬浮球：全字段列表+每行「填写」按钮（填入当前聚焦输入框）+视觉识别入口
│  │  └─ adapters.js          # 站点适配器：北森/智联/Moka/BOSS/Phoenix + data-field-name 直查表
│  ├─ offscreen/
│  │  ├─ ocr.html/.js         # Offscreen OCR：Tesseract.js 本地识别截图（chi_sim+eng 快速模型，零远程请求）
│  ├─ panel/                  # Side Panel 简历编辑器（分组表单/导入导出/JSON直编/设置/隐私）
│  ├─ parser/
│  │  ├─ parse.js             # 入口：按扩展名分发；pdf.js 文本层提取（按 y 聚类成行）
│  │  ├─ docx.js              # 零依赖 ZIP 解析 + DecompressionStream 解压 word/document.xml
│  │  └─ extractor.js         # 文本→字段：分节标题 + 正则抽取（教育/实习/工作/项目/家庭/证书/荣誉/技能）
│  ├─ ml/tf-bridge.js         # TFJS 推理桥（注入页面 ISOLATED 世界，CPU 后端，离线）
│  ├─ models/                 # 预训练模型（67 类字段分类器，weights ~0.9MB，可再训练替换）
│  ├─ utils/                  # schema.js（标准字段 Schema）+ regions.js（GB/T 2260 省市数据）
│  └─ vendor/                 # 离线库：pdf.js 3.11 / TensorFlow.js 3.18 / ocr/（Tesseract.js LSTM + 中文英文语言包）
├─ ml/train/                  # 模型训练脚本（Node + TFJS，全离线）
├─ scripts/gen-icons.js       # 图标生成（零依赖 PNG 编码）
└─ test/                      # 冒烟测试：harness.html + mock-form.html（北森/Moka 混合风格模拟表单）
```

## 安装（开发者模式）

1. 打开 `chrome://extensions`（Edge：`edge://extensions`）
2. 右上角开启 **开发者模式**
3. 点 **加载已解压的扩展程序**，选择 `extension/` 目录
4. 打开任意招聘网站，按 **Ctrl+Shift+B**（Mac：`Cmd+Shift+B`）唤起悬浮球；也可点工具栏图标或右键菜单

> 首次使用：点悬浮球「✎ 编辑简历」→「导入 / 导出」拖入简历文件（PDF/DOC/DOCX/JSON/MD/TXT），10 秒内完成本地解析，或直接手动填写/编辑 JSON。

## 使用流程

1. **录入简历**：Side Panel 里拖入文件自动解析（三种录入方式：文件解析 / 表单编辑 / JSON 直编），所有改动自动保存到 `chrome.storage.local`
2. **打开投递页**：按 `Ctrl+Shift+B` 唤起悬浮球 —— 网申页面保持干净，**不会出现任何角标图标**
3. **手动逐项填写（主交互）**：展开悬浮球面板后列出**全部标准字段**（含多段经历的每一条），每行右侧有「填写」按钮 —— 先点击网页上要填的输入框，再点字段右侧「填写」，该字段的值即填入当前聚焦的输入框；填错了可用「↩ 清空」一键还原
4. **一键填充**：点「⚡ 一键填充」批量写入本页识别到的高置信度字段（≥0.85）；面板里带「本页 / 待确认」标记的行也可以直接点行填入对应控件
5. **特殊控件**：下拉按文本/value 双重匹配（匹配不到选最接近项并提示）；日期自动按站点习惯格式化（`YYYY-MM` ↔ `YYYY年MM月`）；聚焦省/市级联下拉再点「填写」会整组逐级点选（市的选项异步加载会自动重试）；富文本 contenteditable 按语义段落写入；antd Select 类组合下拉走「打开→搜索→点选/回车」异步路径
6. **视觉识别（截图 OCR 兜底）**：悬浮球「👁 视觉识别」或 Side Panel「导入/导出」页按钮——当页面表单由组件库自绘（标签没有 `<label>` 元素、DOM 提取不到）时使用：截取当前视口 → Offscreen 页本地 OCR（Tesseract.js，中英文）→ OCR 行按几何位置（同行左侧/正上方）关联到邻近控件 → 重跑匹配与填充。识别前把目标区域滚入视口并保持前台；首次使用需加载模型（数秒），全程本地无远程请求
7. **分步表单**（北森/Moka）：`webNavigation` + `MutationObserver` 监听路由与 DOM 变化，每步自动重扫，面板随时可用

家庭成员表单会结合同行的关系下拉、区块标题及父亲/母亲固定标签，填写简历中对应亲属的姓名、工作单位和职务；明确标注「申请人姓名」的字段仍填写本人。

页面一次只显示一段教育、实习、工作等经历时，同一标签页的一键填充会按业务组分别推进：第一次填第 1 段，第二次填第 2 段，依此类推。重扫和全次填写失败不会消耗段号，用完后提示该组已填完；同时显示多段时仍按页面位置填写。刷新或同站分步切换会保留进度，切换简历后重新开始。需要从头填写时，点击面板里的「重置段序」（不清除网页内容），或点击「清空」还原填写并重置进度。

## 置信度分档（一键填充用）

| 置信度 | 行为 | 角标颜色（若开启） |
|---|---|---|
| ≥ 0.85 | 一键填充直接写入 | 绿色 |
| 0.5 ~ 0.85 | 点行确认后填入 | 橙色 |
| < 0.5 | 只标记不填 | 灰色 |

页面上默认**不显示**任何角标（可在 Side Panel「设置 → 网页上显示命中高亮与编号角标」重新开启）。每次「确认/修正」都会存一条训练样本到扩展自己的 IndexedDB（不经过页面域存储），可在「设置」页导出 JSONL 用于再训练。

## 模型再训练（可选，全离线）

插件已内置一个用合成语料预训练的 67 类字段分类器（multi-hot char-bigram + 控件类型 → Dense(128) → softmax）。想用真实样本提升命中率：

```bash
cd ml/train
npm install
# 把 Panel「设置」页导出的 fillout-samples.jsonl 放到本目录（可选）
npm run train
# 产出 extension/models/{model.json, weights.bin, meta.json}，重载扩展即生效
```

- 模型 < 2MB，CPU 推理单控件毫秒级；`models/model.json` 不存在时引擎自动退回纯规则打分
- TFJS + 推理桥由后台按需注入页面 ISOLATED 世界，词表/模型全部走 `web_accessible_resources` 本地文件，零远程请求

### 训练面板与语料管理

在 `ml/train` 目录首次执行 `npm install`，然后运行 `npm run dashboard`，浏览器打开 `http://localhost:5173`。

- 「① 喂入语料」打开后即可显示当前参数下的语料预览，无须先开始训练。
- 「语料管理」支持搜索、按来源和类别筛选、分页浏览，以及真实语料的新增、编辑、删除。
- 文本填写网页上的字段标签，例如「教育经历 毕业院校」，类别选择「教育经历 / 学校」，不要填写个人简历值。类别下拉框按业务分组。
- 真实语料自动保存到 `ml/train/fillout-samples.jsonl`，训练与命令行训练均读取同一文件，下次训练生效。合成语料可查看或「复制新增」为真实语料；原始合成规则仍由 `matcher.DICT` 和 `ml/train/corpus.js` 维护。
- 「导入 JSONL」可读取扩展侧栏导出的样本文件，也可使用每行一个 `{"text":"教育经历 毕业院校","label":"education.school"}` 的文件。重复项会跳过；存在错误行时整批拒绝并提示行号，修正后重新导入。标签文本长度为 2～200，符合训练清洗规则。
- 「导出真实语料」导出全部保存记录，不受筛选影响。训练期间暂停修改，仍可浏览和导出；多页面同时编辑时会提示刷新，避免覆盖其他页面的修改。

## 新增站点适配器

通用引擎覆盖绝大多数表单；站点差异写在 `extension/content/adapters.js`：

```js
{
  id: 'my-ats',
  match: (url) => /my-ats\.com/.test(url),          // match(url) -> bool
  getFields: () => [{ dataKey: 'data-field-name' }], // 站点私有字段标记
  resolveKey: (ctrl) => '',                           // 控件 -> 标准 key 强映射
  fillField: (ctrl, value) => undefined,              // 自定义日期弹窗等特殊控件（返回 undefined 走通用引擎）
  transformValue: (key, value, signalText) => value,  // 语义变换（如英文姓名 first/last 拆分）
  expandAddButtons: () => 0                           // 自动展开「添加教育经历」等折叠块
}
```

## 隐私与安全设计

- 简历内容仅存 `chrome.storage.local`；训练样本存扩展域 IndexedDB（`fillout-local`）
- 全代码 **无 fetch/XHR 外发**（唯一 fetch 是本地 `chrome-extension://` 模型文件探测），CSP 为 MV3 默认严格策略，无远程代码
- Side Panel 提供「🗑 清除全部本地数据」（storage + IndexedDB 一键清空），卸载前建议先执行
- 悬浮球/角标渲染在页面根节点的 Closed Shadow DOM 中，不污染站点样式，Esc 可关闭

## 测试

```bash
cd 项目根目录
python -m http.server 8765
# 浏览器打开 http://127.0.0.1:8765/test/harness.html
```

harness 会以扩展 manifest 相同的脚本顺序加载引擎，对模拟 ATS 表单（45 个控件）执行扫描→匹配→填充断言。当前结果：**46/46 全部通过**，覆盖：25 项字段映射、双段教育经历分段、42 项自动填充、日期格式化（ISO 与中文年月）、省市级联（含异步城市加载）、contenteditable 富文本、OCR 标签几何分配（无 label 控件）、combobox 组合控件识别、antd Form.Item 深嵌套标签提取（光大网申同款结构）、antd 无 name Radio 容器分组点选、组件日期选择器年月自动补日。

## 验收标准（DoD）对照

| DoD | 状态 | 说明 |
|---|---|---|
| 1. PDF/DOC 拖入 10 秒生成 resume.json，准确率 ≥85% | ✅ 已实现 | pdf.js/DOCX 本地解析 + 分节启发式抽取；准确率取决于版式，建议用真实简历复核 |
| 2. 五站点投递填充成功率 ≥90% | 🟡 引擎就绪 | 通用引擎 + 五家适配器已写好；真实站点 DOM 会变动，需按上文「适配器指南」现场校准选择器 |
| 3. Ctrl+Shift+B 稳定唤起/隐藏 | ✅ 已实现 | chrome.commands + 内容脚本键盘双路径（带去抖），工具栏/右键菜单亦可 |
| 4. TFJS 首屏推理 <200ms | ✅ 已实现 | 模型 ~0.9MB、CPU 后端单控件毫秒级；无模型时自动退回规则 |
| 5. 控制台无外发请求 | ✅ 已实现 | 代码无远程请求；可用 DevTools Network 面板复核 |
| 6. 离线全可用 | ✅ 已实现 | pdf.js/TFJS/模型/词表全部打包在扩展内 |

## 已知限制

- 扫描型 PDF（无文本层）会提示走 OCR（可粘贴文本到 .txt 导入）
- `.doc` 老格式为 best-effort 提取，建议另存 `.docx`/`.pdf`
- 区县级联数据目前覆盖四个直辖市，其余省份按同格式在 `utils/regions.js` 扩充
- BOSS 直聘网页端简历投递入口有限（App 为主），适配器对 web 聊天式 contenteditable 生效
- 视觉识别（OCR）只覆盖当前视口（滚动后需再点一次识别），纯图片/Canvas 渲染的表单可识别标签但无法定位到 DOM 控件；OCR 结果作为补充信号，置信度阈值与 DOM 识别共用
