# Sources Catalog

`nb-search` ships with **34 built-in providers** and **55 default lanes** (34 search lanes and 21 fetch pipelines), plus explicit opt-in Zhihu, declarative `custom-http`, and local `script` extensions. Use the standalone [nb-extract](https://github.com/NB-Corp/nb-extract) tool for local document conversion and Markdown/resource saving.

::: tip About the dimensions
The relative cost (`free` / `cheap` / `expensive`) and relative latency (`fast` / `medium` / `slow`) in the tables are qualitative metadata labels declared strictly by the runtime configuration. They help an upper-layer orchestrator make coarse-grained choices; they are not actual billing data or benchmark scores.
:::

## Use-case groups and configuration guidance

The official built-in usage guidance (`src/lane-guidance.ts`) divides capabilities into three main groups. **These groups describe use cases and integration paths, not a quality ranking**:

1. **Onboarding: general discovery and reading (`onboarding`)**:
   - **Configuration guidance**: The default is the keyless `duckduckgo.search` lane for general web search. Public HTML pages may trigger challenges or rate limits; the tool reports those errors directly rather than pretending results are empty. Repository search, documentation context, and keyless developer/reference sources (`github.repositories`, `context7.docs`, `hackernews.search`, `wikipedia.search`) can be selected explicitly. You can also configure `tavily.search`, `brave.search`, `exa.search`, `perplexity.search`, `serper.search`, or other sources as `defaults.search_lane` with `defaults.search_lane_fallbacks`. Fetching uses the built-in ordered URL routing package `kiki-common-direct@1` (known GitHub Raw/API, npm, and PyPI metadata use `direct.fetch` only); other public URLs try `direct.fetch` (Defuddle) first and then keyless `jina.reader`.
   - **Typical sources**: `duckduckgo.search`, `keenable.search`, `tinyfish.search`, `brave.search`, `exa.search`, `tavily.search`, `perplexity.search`, `octen.search`, `serper.search`, `nimble.search`, `you.search`, `linkup.search`, `deepseek.search`, `kagi.search`, `bocha.search`, `parallel.search`, `searxng.search`, `zhipu.search`, plus `direct.fetch` and `jina.reader`.
2. **Specialist capabilities (`specialist`)**:
   - **Configuration guidance**: Select these explicitly for particular data types, page extraction, or controlled environments via `--lane`, `--lanes`, or `--pipeline`.
   - **Typical sources**:
     - Code, community, and reference: `github.repositories`, `context7.docs`, `hackernews.search`, `wikipedia.search`, `valyu.search`, `serper.news`.
     - Grounding and social/deep web: `brave.llm-context`, `firecrawl.search`, `grok.x-synthesis`.
     - Dedicated fetchers: `exa.contents`, `tavily.extract`, `firecrawl.scrape`, `parallel.extract`, `keenable.fetch`, `tinyfish.fetch`, `perplexity.context`, `octen.extract`, `serper.scrape`, `nimble.extract`, `you.extract`, `linkup.fetch`, `deepseek.fetch`, `valyu.contents`, `kagi.extract`, `direct.local` (no network egress), `wayback.fetch`, `browser.render`, and `oac.fetch`.
3. **Synthesis and deep research (`research`)**:
   - **Configuration guidance**: Use these for multi-step reasoning, synthesis, or structured research reports. They must be invoked as a single explicit lane and cannot be placed in a multi-source Results preset.
   - **Typical sources**: `exa.synthesis`, `tavily.synthesis`, `tavily.crawl`, `tavily.research`, `grok.synthesis`, `gma.research`, and `oac.synthesis`.

::: info Diagnostics and capability inspection
Run `node scripts/nb-search.mjs --doctor` locally to print a readiness summary with the use-case groups. Call `capabilities` to inspect each source's live port activation and supported modes. The "supported modes" listed below apply to the standard local runtime when no custom `http_transport` is injected; an explicitly injected custom transport disables all async modes. Host UIs can consume the static `PROVIDER_METADATA_CATALOG` exported from the root and `@nb-corp/nb-search/contracts`.
:::

## 34 search lanes

| Lane ID | Provider / operation | Output channel and schema | Supported modes (when ready) | Required credentials and endpoint configuration | Relative cost / latency | Characteristics and endpoint conventions |
|---|---|---|---|---|---|---|
| `brave.search` | `brave/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_BRAVE_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | Independent web search index; appends `/res/v1/web/search` |
| `brave.llm-context` | `brave/llm-context` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_BRAVE_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | LLM Context grounding snippets; appends `/res/v1/llm/context` |
| `keenable.search` | `keenable/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_KEENABLE_API_KEY` optional (official public mode) | free / fast | General search (`/v1/search` with key, `/v1/search/public` keyless) |
| `tinyfish.search` | `tinyfish/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_TINYFISH_API_KEY` required; split host & Auth Mode | free / fast | Default search host `https://api.search.tinyfish.ai` |
| `perplexity.search` | `perplexity/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_PERPLEXITY_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | Perplexity Search API (`POST /search`) |
| `octen.search` | `octen/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_OCTEN_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | Octen Search API (`POST /search`) |
| `serper.search` | `serper/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_SERPER_API_KEY` required; split host & Auth Mode | cheap / fast | Google SERP search (`https://google.serper.dev/search`) |
| `serper.news` | `serper/news` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_SERPER_API_KEY` required; split host & Auth Mode | cheap / fast | Google News search (`https://google.serper.dev/news`) |
| `nimble.search` | `nimble/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_NIMBLE_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | Nimbleway v2 search (`POST /v2/search`) |
| `you.search` | `you/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_YOU_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | You.com web and news search (`POST /v1/search`) |
| `linkup.search` | `linkup/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_LINKUP_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | Linkup search (`POST /v1/search`, `outputType: "searchResults"`) |
| `deepseek.search` | `deepseek/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_DEEPSEEK_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | DeepSeek Tools web search (`POST /v1/tools/search`) |
| `valyu.search` | `valyu/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_VALYU_API_KEY` required; Base URL / Auth Mode optional | cheap / medium | Valyu web and domain-grounded search (`POST /v1/search`) |
| `kagi.search` | `kagi/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_KAGI_API_KEY` required; `api_version: "v1" \| "v0"` | cheap / fast | Kagi search (v1 `POST /api/v1/search` or v0 Bot `GET /api/v0/search`) |
| `bocha.search` | `bocha/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_BOCHA_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | Bocha Chinese and general web search (`POST /v1/web-search`) |
| `hackernews.search` | `hackernews/search` | Results (`nb-search.results@1`) | sync, async | No key required; Base URL optional | free / fast | Keyless Hacker News Algolia search (`/api/v1/search` or `search_by_date`) |
| `wikipedia.search` | `wikipedia/search` | Results (`nb-search.results@1`) | sync, async | No key required; Base URL optional | free / fast | Keyless MediaWiki Wikipedia search with configurable `options.language` |
| `exa.search` | `exa/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_EXA_API_KEY` required; Base URL optional | cheap / fast | Neural search; appends `/search` |
| `exa.synthesis` | `exa/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | `NB_SEARCH_EXA_API_KEY` required; Base URL optional | expensive / medium | Synthesis-oriented search returning summary text and citations |
| `tavily.search` | `tavily/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_TAVILY_API_KEY` required; Base URL optional | cheap / fast | Agent-optimized search; appends `/search` |
| `tavily.synthesis` | `tavily/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | `NB_SEARCH_TAVILY_API_KEY` required; Base URL optional | cheap / medium | Synthesis-oriented results with a direct answer |
| `tavily.crawl` | `tavily/crawl` | Typed (`nb-search.crawl@1`) | sync, async | `NB_SEARCH_TAVILY_API_KEY` required; Base URL optional | cheap / slow | Official Crawl POST returning bounded Markdown documents |
| `tavily.research` | `tavily/research` | Typed (`nb-search.research@1`) | sync, async | `NB_SEARCH_TAVILY_API_KEY` required; Base URL optional | expensive / slow | Official Research Task POST/GET polling |
| `firecrawl.search` | `firecrawl/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_FIRECRAWL_API_KEY` required; Base URL optional | cheap / fast | Search endpoint; appends `/v2/search` |
| `searxng.search` | `searxng/search` | Results (`nb-search.results@1`) | sync, async | No key; `NB_SEARCH_SEARXNG_BASE_URL` required | free / medium | Self-hosted or private aggregated search instance; appends `/search` |
| `zhipu.search` | `zhipu/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_ZHIPU_API_KEY` required; Base URL optional | cheap / fast | Zhipu Web Search; appends `/paas/v4/web_search` |
| `parallel.search` | `parallel/search` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_PARALLEL_API_KEY` required; Base URL / Auth Mode optional | cheap / fast | GA v1 endpoint `/v1/search` with split relay support |
| `github.repositories` | `github/repositories` | Results (`nb-search.results@1`) | sync, async | `NB_SEARCH_GITHUB_TOKEN` optional | free / fast | On-demand repository search; anonymous requests have stricter rate limits |
| `duckduckgo.search` | `duckduckgo/search` | Results (`nb-search.results@1`) | sync, async | No credentials or self-hosted endpoint required | free / medium | **Zero-key default general web search**; reports challenges or rate limits directly |
| `context7.docs` | `context7/docs` | Typed (`nb-search.docs-context@1`) | sync, async | `NB_SEARCH_CONTEXT7_API_KEY` optional | cheap / medium | Framework and code-library documentation context |
| `grok.synthesis` | `grok/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | `NB_SEARCH_GROK_API_KEY` required; Base/Model optional | expensive / slow | xAI Grok Responses API with `web_search` |
| `grok.x-synthesis` | `grok/x-synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | `NB_SEARCH_GROK_API_KEY` required; Base/Model optional | expensive / slow | xAI Grok Responses API with `x_search` |
| `gma.research` | `grok-multi-agent/research` | Typed (`nb-search.multi-agent-research@1`) | sync, async | `NB_SEARCH_GROK_API_KEY` and `NB_SEARCH_GROK_MULTI_AGENT_BASE_URL` required | expensive / slow | Multi-agent research supporting `chat_completions` and `messages` modes |
| `oac.synthesis` | `openai-compatible/synthesis` | Typed (`nb-search.synthesis@1`) | sync, async | `NB_SEARCH_OAC_API_KEY`, `NB_SEARCH_OAC_BASE_URL`, and `NB_SEARCH_OAC_MODEL` required | expensive / slow | Structured synthesis through an OpenAI-compatible Chat Completions endpoint |

## 21 fetch pipelines

| Pipeline ID | Provider / operation | Supported input and output | Supported modes (when ready) | Credential and dependency requirements | Relative cost / latency | Default fetch-chain position and description |
|---|---|---|---|---|---|---|
| `direct.fetch` | `direct-http/fetch` | URL -> `nb-search.fetch@1` | sync, async | No credentials; direct HTTP request | free / fast | **First in the default URL fetch chain**; Defuddle extracts static HTML, JSON, and GitHub API text |
| `jina.reader` | `jina-reader/reader` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_JINA_API_KEY` optional | free / medium | **Second in the default URL fetch chain**; extracts page text and converts it to Markdown |
| `direct.local` | `direct-http/local` | inline / file -> `nb-search.fetch@1` | sync, async | No credentials; `file_scopes` required for files | free / fast | **Only item in the default inline/file fetch chain**; no network egress (`egress: none`) |
| `exa.contents` | `exa/contents` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_EXA_API_KEY` required | cheap / fast | Explicit or custom chain; calls Exa `/contents` |
| `tavily.extract` | `tavily/extract` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_TAVILY_API_KEY` required | cheap / fast | Explicit or custom chain; calls Tavily `/extract` |
| `firecrawl.scrape` | `firecrawl/scrape` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_FIRECRAWL_API_KEY` required | cheap / medium | Explicit or custom chain; calls Firecrawl `/v2/scrape` |
| `keenable.fetch` | `keenable/fetch` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_KEENABLE_API_KEY` optional (official public mode) | free / fast | Calls `/v1/fetch` (or `/v1/fetch/public`) |
| `tinyfish.fetch` | `tinyfish/fetch` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_TINYFISH_API_KEY` required; supports `fetch_base_url` | free / medium | Default fetch host `https://api.fetch.tinyfish.ai` |
| `parallel.extract` | `parallel/extract` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_PARALLEL_API_KEY` required; supports `fetch_base_url` | cheap / medium | GA v1 extraction endpoint `/v1/extract` |
| `perplexity.context` | `perplexity/context` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_PERPLEXITY_API_KEY` required | cheap / medium | Perplexity `/v1/context` extraction |
| `octen.extract` | `octen/extract` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_OCTEN_API_KEY` required | cheap / medium | Octen `/extract` URL content extraction |
| `serper.scrape` | `serper/scrape` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_SERPER_API_KEY` required; supports `fetch_base_url` | cheap / medium | Default scrape host `https://scrape.serper.dev` |
| `nimble.extract` | `nimble/extract` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_NIMBLE_API_KEY` required | cheap / medium | Nimbleway `/v2/extract` with fetch-chain fallback on blocked status |
| `you.extract` | `you/extract` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_YOU_API_KEY` required | cheap / medium | You.com `POST /v1/extract` extraction |
| `linkup.fetch` | `linkup/fetch` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_LINKUP_API_KEY` required | cheap / medium | Linkup `/v1/fetch` extraction |
| `deepseek.fetch` | `deepseek/fetch` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_DEEPSEEK_API_KEY` required | cheap / fast | DeepSeek `/v1/tools/fetch` extraction |
| `valyu.contents` | `valyu/contents` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_VALYU_API_KEY` required | cheap / medium | Valyu `/v1/contents` extraction |
| `kagi.extract` | `kagi/extract` | URL -> `nb-search.fetch@1` | sync | `NB_SEARCH_KAGI_API_KEY` required (v1 only) | cheap / medium | Kagi `/api/v1/extract`; omitted automatically when `api_version: "v0"` |
| `wayback.fetch` | `wayback/fetch` | URL -> `nb-search.fetch@1` | sync | No credentials; queries Wayback archive snapshots | free / medium | Explicit or custom chain for archived snapshots |
| `browser.render` | `browser-render/render` | URL -> `nb-search.fetch@1` | async | Playwright + Chromium required; async only | free / slow | Explicit or custom chain for client-side JS rendering |
| `oac.fetch` | `openai-compatible/fetch` | URL -> `nb-search.fetch@1` | sync | OAC key, Base URL, and Model required | expensive / slow | Explicit or custom chain for model-based extraction |

## Explicit opt-in and custom sources

The built-in adapters below do not create default instances or lanes automatically. Declare them explicitly in `config.json` or host code before enabling them:

- **Declarative HTTP provider (`provider_id: "custom-http"`)**: Connect arbitrary search or fetch HTTP APIs declaratively with `none | bearer | header | query` auth, `{{query}}`/`{{url}}`/`{{limit}}` templates, and dot-path extraction. Runs sync-only with DNS-pinned SSRF protection enabled by default (`allow_private_network: false`). Inspect schemas via `customHttpOptionsSchema` / `getCustomHttpOptionsJsonSchema()` and see [Custom Sources and Script Lanes](/en/sources/custom).
- **Built-in Zhihu source (`provider_id: "zhihu"`)**: Supports community Q&A and column search (`zhihu.search`), Chinese web-wide search (`zhihu.global`), and direct synthesis (`zhihu.synthesis`). Includes a free-quota gate through `GET /api/v1/quota` (default `allow_paid: false`) and a local `keyUsage()` metric. See [Web & Regional Search: opt-in Zhihu](/en/sources/web-search#zhihu).
- **Local script source (`provider_id: "script"`) and SDK custom registration**: Bind trusted local `.js`/`.mjs`/`.ts`/`.mts` modules to standard search lanes that support `sync` and detached `async`, or inject a custom adapter into the host process through `ProviderRegistration`. See [Custom Sources and Script Lanes](/en/sources/custom).
