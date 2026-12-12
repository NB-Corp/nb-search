# 信息源目录 (Sources Catalog)

`nb-search` 内置支持 **35 个数据源适配器**与 **57 条默认通道**（36 个搜索源 + 21 个内容抓取管道），并额外提供显式启用的知乎源、声明式 `custom-http` 与本地 `script` 扩展。本地文档转换与 Markdown/资源保存请使用独立的 [nb-extract](https://github.com/NB-Corp/nb-extract) 工具。

::: tip 维度说明
表格中的相对成本（`free` / `cheap` / `expensive`）和相对延迟（`fast` / `medium` / `slow`）属于运行时配置内严格声明的定性元数据标签，便于上层编排器进行粗粒度选择，并非真实账单计费依据或基准跑分。
:::

## 用途分组与配置选择建议

根据官方内置用途指引（`src/lane-guidance.ts`），能力按业务目标划分为三个主要分组。**这些分组反映的是使用场景与接入路径，而非质量高低的等级排序**：

1. **入门通用检索与原文 (`onboarding`)**：
   - **配置建议**：默认使用免密钥的 `duckduckgo.search` 检索通用网页；公共 HTML 页面可能出现验证或限流，工具会如实报告错误而不会伪装为空结果。仓库检索、文档上下文与开源百科可显式选择 `github.repositories`、`context7.docs`、`hackernews.search`、`wikipedia.search`。也可配置 `tavily.search`、`brave.search`、`exa.search`、`perplexity.search`、`serper.search` 等来源并设为 `defaults.search_lane`（配合 `defaults.search_lane_fallbacks`）；显式默认和选择优先，失败不会静默切换来源。抓取默认开启 `kiki-common-direct@1` 有序 URL 路由（已知 GitHub Raw/API、npm、PyPI 元数据仅走 `direct.fetch`），其余公共 URL 先用 `direct.fetch`（Defuddle），失败时尝试免密的 `jina.reader`。
   - **典型源**：`duckduckgo.search`、`keenable.search`、`tinyfish.search`、`brave.search`、`exa.search`、`tavily.search`、`perplexity.search`、`octen.search`、`serper.search`、`nimble.search`、`you.search`、`linkup.search`、`deepseek.search`、`kagi.search`、`bocha.search`、`parallel.search`、`searxng.search`、`zhipu.search`，抓取管道包含 `direct.fetch` 与 `jina.reader`。
2. **按需专题能力 (`specialist`)**：
   - **配置建议**：针对特定类型数据、网页提取或受控环境显式选用，通常通过 `--lane`、`--lanes` 或 `--pipeline` 直接指定，而非作为全网兜底。
   - **典型源**：
     - 代码、社区与知识库：`github.repositories`、`context7.docs`、`hackernews.search`、`wikipedia.search`、`valyu.search`、`serper.news`。
     - 深度网页/社交/Grounding：`brave.llm-context`、`firecrawl.search`、`grok.x-synthesis`。
     - 专用抓取：`exa.contents`、`tavily.extract`、`firecrawl.scrape`、`parallel.extract`、`keenable.fetch`、`tinyfish.fetch`、`perplexity.context`、`octen.extract`、`serper.scrape`、`nimble.extract`、`you.extract`、`linkup.fetch`、`deepseek.fetch`、`valyu.contents`、`kagi.extract`、`direct.local`（本地零外发）、`wayback.fetch`（历史快照）、`browser.render`（无头 Chromium 渲染）、`oac.fetch`。
3. **综合与深度研究 (`research`)**：
   - **配置建议**：需要模型进行多步推演、生成综合分析或结构化报告的场景。此类源调用开销与延迟相对较高，必须以单个 Lane 显式发起，不支持放入多源 Results Preset。
   - **典型源**：`exa.synthesis`、`tavily.synthesis`、`tavily.crawl`、`tavily.research`、`grok.synthesis`、`gma.research`、`grok.research`、`grok.x-research`、`oac.synthesis`。

::: info 诊断与能力查询
在本地运行 `node scripts/nb-search.mjs --doctor` 可输出包含用途分组指引的配置就绪摘要；调用 `capabilities` 可查看各源实时的端口激活与支持模式。注意下表中列出的“支持模式”适用于默认未注入自定义 `http_transport` 的标准本地运行时；若宿主显式注入了自定义 transport，所有异步模式将被禁用。`readiness` 仅反映本地配置完整度，并非外部上游的在线可用性探测。宿主 UI 可直接消费根入口或 `@nb-corp/nb-search/contracts` 导出的静态 `PROVIDER_METADATA_CATALOG`。
:::

## 36 个搜索源 (Search Lanes)

| Lane 标识 | Provider / 操作 | 输出通道与 Schema | 支持模式 (就绪时) | 必需凭据与端点配置 | 相对成本 / 延迟 | 特征与端点约定 |
|---|---|---|---|---|---|---|
| `brave.search` | `brave/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_BRAVE_API_KEY`；Base URL / Auth Mode 可选 | cheap / fast | 独立网页搜索索引，端点补全 `/res/v1/web/search` |
| `brave.llm-context` | `brave/llm-context` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_BRAVE_API_KEY`；Base URL / Auth Mode 可选 | cheap / fast | LLM Context Grounding 接口，端点补全 `/res/v1/llm/context` |
| `keenable.search` | `keenable/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_KEENABLE_API_KEY` 可选（官方端点支持公开模式） | free / fast | 通用搜索，带 Key 走 `/v1/search`，官方免密走 `/v1/search/public` |
| `tinyfish.search` | `tinyfish/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_TINYFISH_API_KEY`；支持双 Host 与 Auth Mode | free / fast | 默认搜索宿主 `https://api.search.tinyfish.ai`，保留反代路径前缀 |
| `perplexity.search` | `perplexity/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_PERPLEXITY_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | Perplexity Search API，POST `/search` |
| `octen.search` | `octen/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_OCTEN_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | Octen Search API，POST `/search` |
| `serper.search` | `serper/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_SERPER_API_KEY`；支持双 Host 与 Auth Mode | cheap / fast | Google SERP 网页搜索，默认 `https://google.serper.dev/search` |
| `serper.news` | `serper/news` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_SERPER_API_KEY`；支持双 Host 与 Auth Mode | cheap / fast | Google News 资讯检索，默认 `https://google.serper.dev/news` |
| `nimble.search` | `nimble/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_NIMBLE_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | Nimbleway v2 搜索，POST `/v2/search` |
| `you.search` | `you/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_YOU_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | You.com 网页与新闻搜索，POST `/v1/search` |
| `linkup.search` | `linkup/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_LINKUP_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | Linkup 搜索，POST `/v1/search`（`outputType: "searchResults"`） |
| `deepseek.search` | `deepseek/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_DEEPSEEK_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | DeepSeek Tools 网页搜索，POST `/v1/tools/search` |
| `valyu.search` | `valyu/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_VALYU_API_KEY`；支持 Base URL 与 Auth Mode | cheap / medium | Valyu 网页与垂域检索，POST `/v1/search` |
| `kagi.search` | `kagi/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_KAGI_API_KEY`；支持 `api_version: "v1" \| "v0"` | cheap / fast | Kagi 搜索（v1 POST `/api/v1/search` 或 v0 Bot GET `/api/v0/search`） |
| `bocha.search` | `bocha/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_BOCHA_API_KEY`；支持 Base URL 与 Auth Mode | cheap / fast | 博查中文与通用网页搜索，POST `/v1/web-search` |
| `hackernews.search` | `hackernews/search` | Results (`nb-search.results@1`) | sync, async | 无需凭据；Base URL 可选 | free / fast | Hacker News Algolia 免密检索（`/api/v1/search` / `search_by_date`） |
| `wikipedia.search` | `wikipedia/search` | Results (`nb-search.results@1`) | sync, async | 无需凭据；Base URL 可选 | free / fast | MediaWiki Wikipedia 免密百科检索，支持 `options.language` |
| `exa.search` | `exa/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_EXA_API_KEY`；Base URL 可选 | cheap / fast | 神经搜索，端点补全 `/search` |
| `exa.synthesis` | `exa/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | 必需 `NB_SEARCH_EXA_API_KEY`；Base URL 可选 | expensive / medium | 提炼型搜索，返回综合段落与引用 |
| `tavily.search` | `tavily/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_TAVILY_API_KEY`；Base URL 可选 | cheap / fast | 面向 Agent 优化的搜索，端点补全 `/search` |
| `tavily.synthesis` | `tavily/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | 必需 `NB_SEARCH_TAVILY_API_KEY`；Base URL 可选 | cheap / medium | 返回带直接答案回答的提炼型结果 |
| `tavily.crawl` | `tavily/crawl` | Typed (`nb-search.crawl@1`) | sync, async | 必需 `NB_SEARCH_TAVILY_API_KEY`；Base URL 可选 | cheap / slow | 官方 Crawl POST，返回有界 Markdown 文档集合 |
| `tavily.research` | `tavily/research` | Typed (`nb-search.research@1`) | sync, async | 必需 `NB_SEARCH_TAVILY_API_KEY`；Base URL 可选 | expensive / slow | 官方 Research Task POST/GET 轮询，返回内容与来源 |
| `firecrawl.search` | `firecrawl/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_FIRECRAWL_API_KEY`；Base URL 可选 | cheap / fast | 搜索接口，端点补全 `/v2/search` |
| `searxng.search` | `searxng/search` | Results (`nb-search.results@1`) | sync, async | 无需 Key；必需 `NB_SEARCH_SEARXNG_BASE_URL` | free / medium | 自建或私有聚合搜索实例，端点补全 `/search` |
| `zhipu.search` | `zhipu/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_ZHIPU_API_KEY`；Base URL 可选 | cheap / fast | 智谱 Web Search，端点补全 `/paas/v4/web_search` |
| `parallel.search` | `parallel/search` | Results (`nb-search.results@1`) | sync, async | 必需 `NB_SEARCH_PARALLEL_API_KEY`；Base URL / Auth Mode 可选 | cheap / fast | GA v1 端点 `/v1/search`，支持 `search_base_url` 与反代 |
| `github.repositories` | `github/repositories` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_GITHUB_TOKEN` 可选 | free / fast | 按需仓库检索；无 Token 易受匿名频控限制 |
| `duckduckgo.search` | `duckduckgo/search` | Results (`nb-search.results@1`) | sync, async | 无需凭据或自建端点 | free / medium | **零配置默认通用网页搜索**；公共 HTML 检索，遇到验证或限流直接报错 |
| `context7.docs` | `context7/docs` | Typed (`nb-search.docs-context@1`) | sync, async | `NB_SEARCH_CONTEXT7_API_KEY` 可选 | cheap / medium | 框架与代码库文档上下文提取，无 Key 时按公用模式调用 |
| `grok.synthesis` | `grok/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | 必需 `NB_SEARCH_GROK_API_KEY`；Base/Model 可选 | expensive / slow | 基于 xAI Grok Responses API，启用 `web_search` 工具 |
| `grok.x-synthesis` | `grok/x-synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | 必需 `NB_SEARCH_GROK_API_KEY`；Base/Model 可选 | expensive / slow | 基于 xAI Grok Responses API，启用 `x_search` 工具 |
| `gma.research` | `grok-multi-agent/research` | Typed (`nb-search.multi-agent-research@1`) | sync, async | 必需 `NB_SEARCH_GROK_API_KEY` + `NB_SEARCH_GROK_MULTI_AGENT_BASE_URL` | expensive / slow | 深度多代理推演，支持 chat_completions 与 messages 模式 |
| `grok.research` | `grok-research/research` | Typed (`nb-search.research@1`) | async | 必需 `NB_SEARCH_GROK_RESEARCH_API_KEY` + `NB_SEARCH_GROK_RESEARCH_BASE_URL` | expensive / slow | 托管研究侧车深度多源调研，仅异步 job 运行，本地 jobId 直挂远端并支持远端取消 |
| `grok.x-research` | `grok-research/x-research` | Typed (`nb-search.research@1`) | async | 必需 `NB_SEARCH_GROK_RESEARCH_API_KEY` + `NB_SEARCH_GROK_RESEARCH_BASE_URL` | expensive / slow | 托管研究侧车 X 优先深度调研，仅异步 job 运行，支持远端取消 |
| `oac.synthesis` | `openai-compatible/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | 必需 `NB_SEARCH_OAC_API_KEY` + `NB_SEARCH_OAC_BASE_URL` + `NB_SEARCH_OAC_MODEL` | expensive / slow | 基于 OpenAI 兼容 Chat Completions 的结构化综合回答 |

## 21 个抓取管道 (Fetch Pipelines)

| Pipeline 标识 | Provider / 操作 | 适用输入与输出 | 支持模式 (就绪时) | 凭据与依赖要求 | 相对成本 / 延迟 | 默认抓取链位置与说明 |
|---|---|---|---|---|---|---|
| `direct.fetch` | `direct-http/fetch` | URL -> `nb-search.fetch@1` | sync, async | 无需凭据，直接 HTTP 请求 | free / fast | **默认 URL 抓取链第 1 位**；Defuddle 静态提取 HTML、JSON 与 GitHub API 文本 |
| `jina.reader` | `jina-reader/reader` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_JINA_API_KEY` 可选 | free / medium | **默认 URL 抓取链第 2 位**；正文提取与 Markdown 转换 |
| `direct.local` | `direct-http/local` | inline / file -> `nb-search.fetch@1` | sync, async | 无需凭据；file 需配置 `file_scopes` | free / fast | **默认 inline/file 抓取链唯一项**；不出网 (`egress: none`) |
| `exa.contents` | `exa/contents` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_EXA_API_KEY` | cheap / fast | 需显式指定或自定义 chain；调用 Exa 内容提取端点 `/contents` |
| `tavily.extract` | `tavily/extract` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_TAVILY_API_KEY` | cheap / fast | 需显式指定或自定义 chain；调用 Tavily 页面提取端点 `/extract` |
| `firecrawl.scrape` | `firecrawl/scrape` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_FIRECRAWL_API_KEY` | cheap / medium | 需显式指定或自定义 chain；调用 Firecrawl 抓取端点 `/v2/scrape` |
| `keenable.fetch` | `keenable/fetch` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_KEENABLE_API_KEY` 可选（官方端点支持公开模式） | free / fast | 调用 `/v1/fetch`（或 `/v1/fetch/public`）批量 `urls` 抓取 |
| `tinyfish.fetch` | `tinyfish/fetch` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_TINYFISH_API_KEY`；支持 `fetch_base_url` | free / medium | 默认抓取宿主 `https://api.fetch.tinyfish.ai`，保留反代路径前缀 |
| `parallel.extract` | `parallel/extract` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_PARALLEL_API_KEY`；支持 `fetch_base_url` | cheap / medium | GA v1 提取端点 `/v1/extract`，支持 `full_content` |
| `perplexity.context` | `perplexity/context` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_PERPLEXITY_API_KEY` | cheap / medium | 调用 Perplexity `/v1/context` 提取页面上下文正文 |
| `octen.extract` | `octen/extract` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_OCTEN_API_KEY` | cheap / medium | 调用 Octen `/extract` 抽取网页正文 |
| `serper.scrape` | `serper/scrape` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_SERPER_API_KEY`；支持 `fetch_base_url` | cheap / medium | 默认抓取宿主 `https://scrape.serper.dev`，提取 Markdown/文本 |
| `nimble.extract` | `nimble/extract` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_NIMBLE_API_KEY` | cheap / medium | 调用 Nimbleway `/v2/extract`，支持抓取链容灾回退 |
| `you.extract` | `you/extract` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_YOU_API_KEY` | cheap / medium | 调用 You.com POST `/v1/extract` 提取网页内容 |
| `linkup.fetch` | `linkup/fetch` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_LINKUP_API_KEY` | cheap / medium | 调用 Linkup `/v1/fetch` 提取网页内容 |
| `deepseek.fetch` | `deepseek/fetch` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_DEEPSEEK_API_KEY` | cheap / fast | 调用 DeepSeek `/v1/tools/fetch` 读取页面正文 |
| `valyu.contents` | `valyu/contents` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_VALYU_API_KEY` | cheap / medium | 调用 Valyu `/v1/contents` 提取网页正文 |
| `kagi.extract` | `kagi/extract` | URL -> `nb-search.fetch@1` | sync | 必需 `NB_SEARCH_KAGI_API_KEY`（需 v1） | cheap / medium | 调用 Kagi `/api/v1/extract`；设为 `api_version: "v0"` 时自动省略 |
| `wayback.fetch` | `wayback/fetch` | URL -> `nb-search.fetch@1` | sync | 无需凭据；自动查询 Wayback 归档快照 | free / medium | 需显式指定或自定义 chain；适用于页面已下线或需要历史快照的场景 |
| `browser.render` | `browser-render/render` | URL -> `nb-search.fetch@1` | async | 依赖 Playwright + Chromium；仅支持异步 | free / slow | 需显式指定或自定义 chain；通过浏览器内核渲染客户端 JavaScript 页面 |
| `oac.fetch` | `openai-compatible/fetch` | URL -> `nb-search.fetch@1` | sync | 必需 OAC Key + Base URL + Model | expensive / slow | 需显式指定或自定义 chain；使用兼容模型对页面内容进行归纳提取 |

## 显式启用与自定义扩展源 (Opt-in & Custom)

以下内置适配器不会自动创建默认实例或默认通道，需在 `config.json` 或宿主代码中显式声明后启用：

- **声明式通用 HTTP 源 (`provider_id: "custom-http"`)**：无需编写代码即可接入任意自定义搜索/抓取 HTTP API，支持 `none | bearer | header | query` 鉴权、`{{query}}`/`{{url}}`/`{{limit}}` 模板、点路径结果映射，默认经 DNS 固定 SSRF 守卫（`allow_private_network: false`），仅支持同步模式。配置校验 Schema 可通过 `customHttpOptionsSchema` / `getCustomHttpOptionsJsonSchema()` 获取，完整示例见[自定义源与脚本 Lane](/sources/custom)。
- **知乎内置源 (`provider_id: "zhihu"`)**：支持社区问答与专栏检索（`zhihu.search`）、中文全网检索（`zhihu.global`）以及直达综合回答（`zhihu.synthesis`），内置 `GET /api/v1/quota` 免费额度门禁（默认 `allow_paid: false`）与本地 `keyUsage()` 指标。完整 Schema v4 配置见[网页搜索源：显式启用知乎](/sources/web-search#zhihu)。
- **本地脚本源 (`provider_id: "script"`) 与 SDK 自定义注册**：将可信本地 `.js`/`.mjs`/`.ts`/`.mts` 模块绑定为支持 `sync` 与 detached `async` 的标准搜索通道，或通过 `ProviderRegistration` 在宿主进程内注入自定义适配器。详见[自定义源与脚本 Lane](/sources/custom)。
