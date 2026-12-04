# bioinfobuddy

面向大学生和科研人员的生信对话与案例学习工具。桌面客户端内置工作台、教程与案例资源，可在本机导入生信数据文件和实验目录。网页版从首页进入工作台。两端均可配置国内模型 API 进行对话。

## 桌面安装包

本仓库维护 Agent、桌面客户端和安装包。构建机使用 Apple Silicon Mac、Node.js 22.18+（22.x）或 24.2+、Python 3.9+，并可调用系统的 `codesign` 和 `hdiutil`。Windows 安装器采用 NSIS 3.13。macOS 26 上脚本会自动获取该版本，其他构建主机需先安装 NSIS 3.13。首次构建会下载 Electron 45.3.3 并核对 SHA-256。

```bash
npm ci --ignore-scripts
npm run test:desktop
npm run build:desktop-web
npm run package:desktop
```

`release/` 下的 `BioInfoBuddy-<版本>-macOS-arm64.dmg` 适用于 macOS 13 及以上 Apple Silicon，可将应用拖入 Applications。`BioInfoBuddy-<版本>-Windows-x64-Setup.exe` 适用于 64 位 Windows 10 及以上，安装在当前用户目录，并加入开始菜单与系统卸载列表。打包命令会输出两份文件的 SHA-256。两个安装包可放在同一目录交给官网维护者。维护者在独立官网仓库运行 `npm run stage:release -- "<交付安装包所在目录>"`，即可登记版本、大小和校验值，准备上架。

## 功能

- **粒子启动页**：首页采用雾白、墨蓝与靛蓝配色，DNA 双螺旋与蛋白质折叠全程由蓝紫—青蓝渐变粒子构成，静止时也保留清晰的点云质感。两种造型分别适配显示空间，自动轮播时粒子散开重组，也可用鼠标左键点击或 Enter / 空格键切换；支持深浅主题、暂停、视角与指针交互设置，遵循系统减少动态效果设置。点击“开始探索”进入工作台；工作台直达地址为 `/?view=chat`。粒子运行时来源及许可见 [第三方说明](THIRD_PARTY_NOTICES.md)。
- **AI 对话**：DeepSeek、通义千问、智谱 GLM、Kimi、豆包、MiniMax、百度文心。达到单次输出上限时会接着写入同一条回复。停止或刷新后可点击“继续生成”。密钥按提供商独立保存，模型配置和官方文档见 [模型 API](docs/model-api.md)。
- **自动分析与出图**：桌面端收到分析或绘图任务后，Agent 检查本机环境和数据，保存完整 R / Python 脚本，再自动运行；随后读取真实日志与输出，修正脚本并继续分析。聊天内显示运行状态、日志、图片与下载按钮，可随时停止。输入数据保持原始文件名和目录；压缩包由分析脚本解压。多步骤分析可接续前次输出。
- **对话脚本**：回复正文显示纯文字。Agent 编写或修改脚本时，输入框上方按文件显示新增和删除的行数。点击文件名可预览、下载该版脚本，历史对话保留每轮的版本。桌面端的脚本预览仍可选择环境及输入数据手动重跑。明确要求只编写代码时，Agent 按要求保存脚本。网页版提供代码预览与下载。
- **本机文件阅读**：在 AI 对话通过「＋ 文件」或「文件夹」导入资料，直接提问，也可从「查看文件清单」按路径找文件并预览。TXT、Markdown、代码、日志、JSON、XML 支持按行、末行和关键词查询。CSV、TSV、XLS、XLSX 和 ODS 可以指定工作表、列名或单元格，例如「第二张工作表 B17 是多少」。已导入的文件和当前对话脚本生成的结果可使用同一读取工具。
- **阅读 Word**：在对话中选中已导入的 `.docx` 或 Word 97–2003 `.doc`，即可询问正文或表格里的具体数值。导入整个文件夹时也可以指定其中的文档。打开「查看文件清单」并点击「阅读正文和表格」可在本机翻阅。以前导入的 Word 也能使用此功能。扫描图片中的文字需要 OCR。旧版 `.doc` 超过 64 MiB 或 400 万字符时，可另存为 `.docx` 后读取。
- **PDF、演示文稿和图片**：Electron 可按页读取 PDF 文字和扫描件、按幻灯片读取 PPTX 的文字、表格和图表，图片可在本机 OCR。在模型设置为支持视觉输入的模型勾选识图后，询问图像内容时可发送所选页的缩略图。ZIP、TAR 及其常见压缩格式可先查成员目录，再按名称读取成员。
- **生信数据**：在 Electron 中可查询 H5AD、10x MEX/HDF5 和 Visium 的数据结构、条形码、基因或空间坐标，以及 Seurat RDS 的样本分组和图层。按名称查询 FASTA/FASTQ 记录，按基因组区间查看 SAM/BAM/VCF/BCF，或读取 Parquet 表格、HDF5 内部成员。导入 10x/Visium 时选包含矩阵、features、barcodes 及 spatial 子目录的上层目录。
- **本机依赖**：macOS 的 PDF 和图片使用系统 PDFKit/Vision。PPTX 和归档使用 Python 3。Windows/Linux 的 PDF 和图片后备读取使用 pypdfium2、Pillow 与本机 Tesseract（中文 OCR 需要相应语言包）。组学扩展可在读数用的 Python 环境执行 `python -m pip install -r python/file-reader-requirements.txt`；可用 `BIOINFO_READER_PYTHON` 指定解释器。
- **数据分析技能**：网页技能库提供搜索、分类、流程详情和“我的技能”。可添加、停用、移除及下载内置技能；AI 按需加载已启用的流程，或从技能页直接开始对话。添加记录保存在当前浏览器，不安装本机环境。
- **历史结果**：运行记录可查看桌面端在当前对话执行的脚本，以及以往保存的绘图结果。网页端提供脚本预览和下载。
- **参考基因组**：301 个版本，可搜索物种、组装版本、登录号并访问原始下载站点；逐条来源与移除原因见 `docs/reference-genomes-audit.json`。
- **案例与图表**：PBMC2700 单细胞四图与 GBM1 空间转录组九图，提供解读、参数、配色、R / Python / Quarto 代码和跨平台环境指南下载。四篇专题按原始 Markdown 合并、拆分，采用文档阅读布局；内容来源与生成方式见 [教程说明](docs/tutorial-reading.md)。技能库提供五项组学方法指导。
- **完整资料下载**：全部 44 个 V1.0 原文件原样保留。约 280 MB 原 ZIP 分为七份，网页可逐份校验并合并下载；另提供约 7.6 MB 的单细胞复现包、43 MB 的空间复现包，以及教程与原文包。落位与验证说明见 [V1.0 资料接入](docs/v1-materials.md)。

桌面端通过“环境配置”安装分析环境，或选用已安装的系统 R / Python。Agent 可在当前对话自动启动分析脚本，读取运行状态、日志和实际输出文件；用户也可手动运行或停止。

组学案例中的结果来自用户提供的附件。网页用户可下载案例脚本并在本机运行。

## 启动网站

需要 Node.js 22.18+（22.x）或 24.2+。

```bash
npm ci --ignore-scripts
npm run dev
```

打开 `http://127.0.0.1:5173`。命令同时启动网页与 `/api/chat` 转发服务，不需要 Python 即可使用 AI 对话和参考基因组。

开发者需要运行云端表格绘图模板时，在网站服务端安装 Python 3.11–3.13，然后运行：

```bash
npm run setup:python
npm run dev
```

启动脚本发现项目 `.venv` 或指定了 `BIOINFO_PYTHON` 时，会启动本站分析 API。普通网站访问者无需安装 Python。`npm run dev:cloud` 显式启用分析 API；`npm run dev:web` 只启动前端，依赖已有 API 服务。

生产本机预览：`npm run build` 后运行 `npm start`。云端部署见 [Vercel 部署说明](docs/vercel-deployment.md)。

## 数据流

| 内容 | 处理与保存位置 |
| --- | --- |
| API Key | 默认在当前标签会话保存；勾选“记住”后保存于此浏览器。经本站 API 转发到所选官方平台，本站代码不持久保存或记录密钥 |
| 模型请求 | 发送对话和回答问题所需的文件摘录、统计或坐标。启用视觉输入时也会发送本轮所查图页的缩略图 |
| 文件导入与阅读 | 原件按块保存在本机 IndexedDB。已建立的文字索引可以复用，桌面读取器按需缓存选中的文件及配套索引。移除数据集会清理其本地缓存 |
| 旧版网页表格绘图模板 | 调用模板时，`/api/analysis` 接收不超过 2 MB 的表格并临时处理，请求结束后清理工作目录 |
| 导入文件、方案、图表、聊天 | 当前浏览器的 IndexedDB；不同浏览器和域名不会自动同步 |
| 参考基因组下载 | 链接指向原始数据站点 |
| 组学案例与下载 | 本站静态资源，按需读取；不需要模型密钥，不自动将矩阵或图片发给模型 |

请及时下载重要结果；清除网站存储会删除浏览器中的文件与记录。桌面端在用户选定的本机环境中执行脚本。

## 开发与验证

```bash
npm run typecheck
npm run test:automation
npm run build
npm run test:cloud
npm run test:particles
npm run test:python
```

- `config/model-providers.json`：前后端共用的国内模型配置及官方文档来源。
- `web/src/Chat.tsx`：对话、模型设置、统一导航。
- `web/src/RunHistory.tsx`：历史运行记录与结果下载。
- `web/src/agent-tools.ts`：读取真实数据与历史结果的受限工具。
- `web/src/skill-catalog.ts`、`skill-library.ts`、`SkillStore.tsx`：内置技能目录、浏览器添加记录与技能商店。新增技能需声明输入、输出、流程和限制，使用已存在的网站工具。
- `web/src/OmicsResources.tsx`、`OmicsGuides.tsx`、`omics-content.ts`：案例、图文教程及下载入口；`resource-download.ts` 负责可取消的逐包校验下载。
- `scripts/prepare-v1-resources.py`：从用户提供的 V1.0.zip 确定性生成资源、复现 ZIP、原始分包和 SHA-256 清单。开发细节见 `docs/v1-materials.md`。
- `api/analysis.py`、`python/engine.py`：临时工作目录中的固定分析模板。
- `serverless/chat-handler.mjs`：官方 API 转发、参数适配、错误脱敏。

源码中的旧 CLI / Harness 插件供独立开发使用，不是网站启动依赖。历史验证记录见 `docs/validation.md`，不得将旧版本结果当作当前版本验收。
