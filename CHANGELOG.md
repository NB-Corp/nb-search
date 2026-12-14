# Changelog

## 0.6.1 - 2026-12-14

### Added

- Added the async-only `grok-research` provider (`grok.research` and `grok.x-research`) targeting the managed research sidecar with idempotent PUT submission, bounded lease polling, strict terminal-result validation, and remote cancellation (`remote_cancel` confirmed/unconfirmed state).
- Added the `async_only` operation contract so async-only lanes expose only `async` execution, reject `sync` execution before egress, and enforce single scalar queries.

### Fixed

- Isolated browser-safe contract schemas in `@nb-corp/nb-search/contracts` from Node-only runtime modules.
- Stopped polling `grok-research` jobs immediately when PUT acknowledges cancellation.

## 0.6.0 - 2026-12-03

### Added

- Expanded the built-in catalog to **34 providers** and **55 default lanes** (34 search lanes and 21 fetch pipelines) by adding 14 native search/fetch adapters: **Keenable** (`keenable.search`, `keenable.fetch`), **TinyFish** (`tinyfish.search`, `tinyfish.fetch`), **Perplexity** (`perplexity.search`, `perplexity.context`), **Octen** (`octen.search`, `octen.extract`), **Serper** (`serper.search`, `serper.news`, `serper.scrape`), **Nimbleway** (`nimble.search`, `nimble.extract`), **You.com** (`you.search`, `you.extract`), **Linkup** (`linkup.search`, `linkup.fetch`), **DeepSeek Tools** (`deepseek.search`, `deepseek.fetch`), **Valyu** (`valyu.search`, `valyu.contents`), **Kagi** (`kagi.search`, `kagi.extract`, including `api_version: "v0"` Bot-auth mode), **Bocha** (`bocha.search`), **Hacker News Algolia** (`hackernews.search`, keyless), and **Wikipedia MediaWiki** (`wikipedia.search`, keyless).
- Added the declarative **`custom-http`** provider (`provider_id: "custom-http"`) for user-defined HTTP search and fetch endpoints with dot-path response mapping, `{{query}}` / `{{url}}` / `{{limit}}` templating, `none | bearer | header | query` auth modes, DNS-pinned SSRF protection via vendored `guardedFetch` by default, atomic `options.auth` merge semantics, and opaque JSON `body` preservation. Exported `customHttpOptionsSchema` and `getCustomHttpOptionsJsonSchema()` from the root and `@nb-corp/nb-search/contracts`.
- Added the static UI-facing provider metadata catalog (`PROVIDER_METADATA_CATALOG`, `listProviderMetadata()`, `getProviderMetadata()`) covering all 34 built-in providers from both root and `@nb-corp/nb-search/contracts`, keeping `capabilities` compact without embedding JSON Schemas or prose.
- Added split per-operation endpoints (`search_base_url`, `fetch_base_url`), proxy-friendly `auth_mode: "auto" | "x-api-key" | "bearer"`, `defaults.search_lane_fallbacks`, and forward-compatible tolerant configuration loading (`compat: "tolerant"` or `NB_SEARCH_CONFIG_COMPAT=tolerant`) returning structured `ConfigurationWarning[]`.
- Upgraded **Parallel** to GA v1 (`/v1/search` and new `parallel.extract` via `/v1/extract`) and **Brave** with `brave.llm-context` (`/res/v1/llm/context`) plus `429 QUOTA_LIMITED` and `X-RateLimit-Reset` classification.

### Changed

- Unified HTTP provider adapters onto a shared `http-adapter` foundation with consistent auth injection, error classification (including Perplexity `401 insufficient_quota` and DeepSeek `/v1/tools/fetch` `403` policy pass-through in `KeyScheduler`), and bounded redirect handling.
- Modernized runtime internals onto Node.js 24 standard library primitives (`@types/node` `^24.0.0`, `util.MIMEType`, `URLPattern`, `AbortSignal.any`/`timeout`, `Promise.withResolvers`).
- Kept configuration schema `"4"`, result/fetch/capability envelope schema `"3.0"`, registry schema `"1"`, keyless default `duckduckgo.search`, and default URL fetch chain `direct.fetch -> jina.reader` backward compatible.

## 0.5.2 - 2026-11-15

### Added

- Added the English documentation overview (`/en/`), `sitemap.xml`, `robots.txt`, OpenGraph and Twitter card metadata (`og-card.png`), JSON-LD `SoftwareSourceCode` and `SoftwareApplication` structured data, and build-generated `llms.txt` and `llms-full.txt` indexes on the VitePress documentation site.
- Added npm discovery `keywords`, pointed `package.json` `homepage` to `https://nb-corp.github.io/nb-search/`, and added repository `glama.json` metadata.

### Changed

- Reorganized `README.md`, `README.zh-CN.md`, and `SKILL.md` for proportional multi-source coverage, zero-key quickstart commands, MCP/Skill/SDK onboarding, and competitive trade-off comparison, while relocating provider-specific Zhihu configuration and detailed `keyUsage()` reference material to the documentation site.
- Updated VitePress guides and source catalog pages for `0.5.x` behavior, including `duckduckgo.search` zero-key default search, Defuddle `direct.fetch` extraction, ordered URL routing, and `npx` MCP server configuration.

## 0.5.1 - 2026-11-15

### Added

- Added the opt-in Zhihu provider (`provider_id: zhihu`) with `zhihu.search`, `zhihu.global` and typed `zhihu.synthesis` lanes. No Zhihu provider instance, credential slot or lane is added to the defaults. The content-search operations use the official API paths; Zhida synthesis defaults to `zhida-fast-1p5` and returns `nb-search.synthesis@1`.
- Added a fail-closed free-quota guard backed by `GET /api/v1/quota`, with per-API request counters from `KeyUsage.usage.meters`, a preserved legacy credits summary, Asia/Shanghai daily reset, caching only when more than 32 requests remain (up to 60 seconds), runtime-wide per-credential reservations, and retained charges across uncertain interrupted sends until upstream `TotalUsed` advances or midnight reset. Wallet billing requires explicit `allow_paid: true`.

### Changed

- Zhihu `base_url` prefixes are preserved when appending configured endpoint paths; Tavily and Firecrawl usage requests also retain configured prefixes.

## 0.5.0 - 2026-11-14

### Added

- General-web search now defaults to keyless DuckDuckGo HTML without registration or lane selection. Configured defaults, explicit removals and lane choices are preserved; errors never switch providers. Challenges and unrecognized pages fail rather than returning empty results, and 429 retains Retry-After metadata. DuckDuckGo adapter version 2 changes operation fingerprints; finish version-1 jobs before upgrading. GitHub and Context7 remain explicit specialist choices.
- Added default-on ordered URL routing, the versioned `kiki-common-direct@1` rule package, route/attempt receipts, and browser-safe public contracts. Explicit pipelines take precedence; direct-only rules do not silently add paid fallback.
- Exported captured configuration/runtime composition, credential rebinding, hosted worker launch/run hooks, and approved file identity capture. Hosts can reuse standard defaults and resolution without substitute config files.
- Added the official Tavily typed crawl and research-task lanes, preserving Bearer authentication and bounded POST/GET task polling.

### Changed

- Direct URL HTML now uses Defuddle 0.19.3 with linkedom, without extractor networking. Raw text retains source whitespace; JSON and GitHub contents/readme responses produce readable bounded projections. Empty HTML fails rather than passing a page shell; empty plain bodies report `empty`.
- Direct supports detached async; routing is frozen at admission and retained on get/read and execution-failure artifacts. Existing SSRF/redirect/abort/byte limits and file identity protections remain in place. Zod stays an external production dependency so public schema declaration types are nameable by downstream packages.
- Configuration schema `4` and envelope schema `3.0` remain compatible through optional routing fields. Direct approved-file identity handling and Tavily API parity change adapter fingerprints; finish older Direct/Tavily jobs before upgrading. Persisted jobs are never silently rebuilt. Public DuckDuckGo HTML search may be blocked by CAPTCHA.

## 0.4.0 - 2026-09-08

### Added

- Added trusted local JavaScript and erasable TypeScript script lanes, configured through the standard SDK/CLI provider settings, with synchronous and detached asynchronous execution.
- Exported script module types and included a runnable, no-network example.
- Added `resolveProviderOperation` for offline host inspection of Exa, GMA and script operations, sharing validation, defaults and endpoint resolution with the actual adapters.

### Compatibility

- Existing search/fetch/capabilities calls and in-process provider registrations remain supported. Script modules run with host permissions and must cooperate with cancellation; they are not sandboxed or content-pinned.
- Cloud hosts can reuse SDK operation metadata instead of duplicating provider protocols. Unsupported offline endpoint resolution is reported explicitly.

## 0.3.1 - 2026-09-08

### Fixed

- GMA requests now use streaming for both chat and messages protocols, with complete SSE parsing and rejection of interrupted or failed responses.
- GMA research defaults to a 10-minute deadline unless a request or configuration explicitly supplies a timeout; ordinary search keeps its 30-second default.
- HTTP 524 is classified as retryable for callers with an explicit retry policy.

### Changed

- Added bilingual product landing pages and themed SVG assets.
- Clarified search and webpage reading in nb-search, with document conversion and resource export available through nb-extract. Existing fetch interfaces remain compatible.
- Published the official CLI, MCP and Skill entry points to npm, including the changes documented under 0.3.0.

## 0.3.0 - 2026-09-08

### Added

- Added the callable remote client SDK (`createNbSearchRemoteClient`) and HTTP protocol v1 client contract with strict response validation, bounded streams, non-retry policy, and URL-only fetch boundaries.
- Added formal CLI profiles, `--stdin` single UTF-8 JSON inputs, `--wait` budget execution, complete artifact reconstruction via `read --all`, default local follow-ups with explicit profile requirement for remote jobs (`get`, `read`, `cancel`), and standardized exit codes (`0`, `2`, `3`, `4`, `5`, `6`, `7`).
- Added official skill launcher support for package root and nested `skills/nb-search` structures.
- Added explicit offline migration tooling (`--import-search-layer --dry-run` and `--apply`) with separate protected credential storage (`secrets.json` and `remote-secrets.json`).
- Added GMA `messages` relay contract and strict HTTP 3xx redirect rejection to protect credentials from unintended forwarding.
- Added concurrent reader snapshot coordination, safe writer transaction markers, and lane purpose catalog guidance (`src/lane-guidance.ts` and `scripts/lane-guidance.mjs`).
- Added trusted in-process `http_transport` injection option to `createNbSearchRuntime` with root exports for `HttpRequest`, `HttpResponse`, `HttpTransport`, and `ResponseLimitError`.
- Added VitePress documentation site framework, continuous integration checks, and release readiness verification tooling.

### Changed

- Simplified local environment admission by removing redundant ACL/owner/mode checks and initialization barriers while preserving standard file creation modes and symlink/junction support.
- Updated default fetch quality rules to `min_content_chars: 0` and `blocked_markers: []`, and raised default synchronous `max_inline_bytes` to 16 MiB.
- Updated GMA adapter to version 2; in-flight version-1 jobs must complete before upgrade.
- Configuration schema `4` and result schema `3.0` remain unchanged; HTTP protocol `1` has its own version.
- Local readers no longer require a persistent global command lock; follow-up job commands default to the local connection.

## 0.2.0 - 2026-09-04

### Added

- Added the public `runtime.fetch` action union, default fetch chains, nine built-in fetch pipelines, and sync/async fetch job envelopes.
- Added schema-v4 configuration inputs and parsers for in-process hosts: `CanonicalConfigPatch`, `parseConfigPatch`, and `parseResolvedConfig`.
- Added provider registrations, fifteen built-in search lanes, typed query operations, presets, and explicit default-lane selection.
- Added capability descriptors for providers, configured provider instances, search lanes, fetch pipelines, defaults, readiness, redacted credential status, and the extensible `CapabilityIssueCode` type.
- Added packaged `SKILL.md`, `.env.example`, and runtime contract documentation, plus the optional Playwright peer dependency for browser rendering.

### Changed

- Replaced the 0.1 research-specific runtime methods with the generic `search` and `fetch` `run | get | read | cancel` action unions.
- Updated public envelopes and error codes to schema version `3.0`; configuration uses schema version `4`.
- A search call without an explicit selector now uses `defaults.search_lane` and returns `DEFAULT_NOT_CONFIGURED` when no default is configured.
- Credential slots are provider-scoped; a provider instance cannot consume a slot declared for another provider.
