import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  CONFIG_SCHEMA_VERSION,
  parseConfigPatch,
  parseResolvedConfig,
  stableFingerprint,
  type CanonicalConfig,
  type CanonicalConfigPatch,
  type ConfigCompatMode,
  type ConfigurationWarning,
  type ExecutionConfig,
  type ProviderInstanceConfig,
} from './config-schema.ts';
import { NbSearchError } from './errors.ts';
import { DEFAULT_GROK_MODEL } from './providers/grok-responses.ts';
import { GROK_RESEARCH_PROFILES } from './providers/grok-research.ts';
import { DEFAULT_GMA_EFFORT, DEFAULT_GMA_MODEL } from './providers.ts';

export type WorkerGrant = { kind: 'environment'; name: string } | { kind: 'opaque'; id: string };
export interface SecretBinding { credential_slot_id: string; provider_id: string; value: string; values?: readonly string[]; worker_grant: WorkerGrant }
/** A single legacy key or an ordered comma-separated key list. Never include key material in errors. */
export function parseCredentialKeys(value: string): readonly string[] {
  const keys = value.split(',').map((key) => key.trim());
  if (keys.length > 32 || keys.some((key) => key.length === 0) || new Set(keys).size !== keys.length) throw new NbSearchError('CONFIGURATION_ERROR', 'Credential key list must contain 1–32 distinct nonempty keys.');
  return keys;
}
export type SecretBindings = ReadonlyMap<string, SecretBinding>;
export interface ResolvedConfiguration {
  config: CanonicalConfig;
  config_revision: string;
  config_fingerprint: string;
  secret_bindings: SecretBindings;
  canonical_path: string;
  explicit_search_timeout_ms: boolean;
  compat: ConfigCompatMode;
  warnings: readonly ConfigurationWarning[];
}
export interface ResolveConfigurationOptions {
  env?: NodeJS.ProcessEnv;
  config?: CanonicalConfigPatch;
  overrides?: CanonicalConfigPatch;
  cwd?: string;
  homeDirectory?: string;
  compat?: ConfigCompatMode;
}
export interface SearchTimeoutLane { provider_id: string; operation_id: string; instance_options?: Readonly<Record<string, unknown>> }
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
export const DEFAULT_GMA_SEARCH_TIMEOUT_MS = 600_000;
export const DEFAULT_TAVILY_RESEARCH_TIMEOUT_MS = 900_000;
export const DEFAULT_TAVILY_CRAWL_TIMEOUT_MS = 180_000;
export function resolveCompatMode(compat: ConfigCompatMode | undefined, env: NodeJS.ProcessEnv = process.env): ConfigCompatMode {
  if (compat !== undefined) return compat;
  return env['NB_SEARCH_CONFIG_COMPAT']?.trim().toLowerCase() === 'tolerant' ? 'tolerant' : 'strict';
}
export function resolveSearchTimeout(inputTimeoutMs: number | undefined, lanes: readonly SearchTimeoutLane[], configuredTimeoutMs: number, configuredExplicit: boolean): number {
  const grokCaps = lanes.flatMap((lane) => lane.provider_id === 'grok-research' ? [grokResearchTimeoutCapMs(lane)] : []);
  if (grokCaps.length > 0) {
    // Profile budgets are remote-enforced deadlines: a longer local budget would outlive the task,
    // while the implicit 30s default must not truncate a deep research run.
    const cap = Math.max(...grokCaps);
    return Math.min(inputTimeoutMs ?? (configuredExplicit ? configuredTimeoutMs : cap), cap);
  }
  if (inputTimeoutMs !== undefined) return inputTimeoutMs;
  if (configuredExplicit) return configuredTimeoutMs;
  if (lanes.some((lane) => lane.provider_id === 'grok-multi-agent' && lane.operation_id === 'research')) return DEFAULT_GMA_SEARCH_TIMEOUT_MS;
  if (lanes.some((lane) => lane.provider_id === 'tavily' && lane.operation_id === 'research')) return DEFAULT_TAVILY_RESEARCH_TIMEOUT_MS;
  if (lanes.some((lane) => lane.provider_id === 'tavily' && lane.operation_id === 'crawl')) return DEFAULT_TAVILY_CRAWL_TIMEOUT_MS;
  return configuredTimeoutMs;
}
function grokResearchTimeoutCapMs(lane: SearchTimeoutLane): number { return lane.instance_options?.['profile'] === 'quick' ? GROK_RESEARCH_PROFILES.quick.timeout_ms : GROK_RESEARCH_PROFILES.deep.timeout_ms; }
const instance = (provider_id: string, credential_slot_id: string | undefined, options: Record<string, unknown> = {}, base_url?: string): ProviderInstanceConfig => ({ provider_id, enabled: true, ...(credential_slot_id === undefined ? {} : { credential_slot_id }), ...(base_url === undefined ? {} : { base_url }), options });
export const DEFAULT_FETCH_BLOCKED_MARKERS = ['cf-challenge', 'cf-mitigated', 'verify you are human', 'just a moment', 'please enable javascript', '__cf_chl'] as const;
export function defaultConfiguration(home: string): CanonicalConfig {
  return {
    schema_version: CONFIG_SCHEMA_VERSION, home, jobs_root: resolve(home, 'jobs'), retention_hours: 72, log_level: 'warn',
    provider_instances: {
      'exa.default': instance('exa', 'exa.default'), 'tavily.default': instance('tavily', 'tavily.default'),
      'jina-reader.default': instance('jina-reader', 'jina-reader.default'), 'firecrawl.default': instance('firecrawl', 'firecrawl.default'),
      'brave.default': instance('brave', 'brave.default'),
      'keenable.default': instance('keenable', 'keenable.default'), 'tinyfish.default': instance('tinyfish', 'tinyfish.default'),
      'perplexity.default': instance('perplexity', 'perplexity.default'), 'octen.default': instance('octen', 'octen.default'),
      'serper.default': instance('serper', 'serper.default'), 'nimble.default': instance('nimble', 'nimble.default'),
      'you.default': instance('you', 'you.default'), 'linkup.default': instance('linkup', 'linkup.default'),
      'deepseek.default': instance('deepseek', 'deepseek.default'), 'valyu.default': instance('valyu', 'valyu.default'),
      'kagi.default': instance('kagi', 'kagi.default'), 'bocha.default': instance('bocha', 'bocha.default'),
      'hackernews.default': instance('hackernews', undefined), 'wikipedia.default': instance('wikipedia', undefined),
      'context7.default': instance('context7', 'context7.default'), 'zhipu.default': instance('zhipu', 'zhipu.default'),
      'github.default': instance('github', 'github.default'), 'duckduckgo.default': instance('duckduckgo', undefined),
      'parallel.default': instance('parallel', 'parallel.default'), 'searxng.default': instance('searxng', undefined),
      'openai-compatible.default': instance('openai-compatible', 'openai-compatible.default'),
      'grok.default': instance('grok', 'grok.default', { model: DEFAULT_GROK_MODEL }),
      'grok-multi-agent.default': instance('grok-multi-agent', 'grok-multi-agent.default', { model: DEFAULT_GMA_MODEL, reasoning_effort: DEFAULT_GMA_EFFORT }),
      'grok-research.default': instance('grok-research', 'grok-research.default'),
      'direct-http.default': instance('direct-http', undefined), 'wayback.default': instance('wayback', undefined),
      'browser-render.default': instance('browser-render', undefined),
    },
    credential_slots: {
      'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY' }, 'tavily.default': { provider_id: 'tavily', env: 'NB_SEARCH_TAVILY_API_KEY' },
      'jina-reader.default': { provider_id: 'jina-reader', env: 'NB_SEARCH_JINA_API_KEY' }, 'firecrawl.default': { provider_id: 'firecrawl', env: 'NB_SEARCH_FIRECRAWL_API_KEY' },
      'brave.default': { provider_id: 'brave', env: 'NB_SEARCH_BRAVE_API_KEY' },
      'keenable.default': { provider_id: 'keenable', env: 'NB_SEARCH_KEENABLE_API_KEY' }, 'tinyfish.default': { provider_id: 'tinyfish', env: 'NB_SEARCH_TINYFISH_API_KEY' },
      'perplexity.default': { provider_id: 'perplexity', env: 'NB_SEARCH_PERPLEXITY_API_KEY' }, 'octen.default': { provider_id: 'octen', env: 'NB_SEARCH_OCTEN_API_KEY' },
      'serper.default': { provider_id: 'serper', env: 'NB_SEARCH_SERPER_API_KEY' }, 'nimble.default': { provider_id: 'nimble', env: 'NB_SEARCH_NIMBLE_API_KEY' },
      'you.default': { provider_id: 'you', env: 'NB_SEARCH_YOU_API_KEY' }, 'linkup.default': { provider_id: 'linkup', env: 'NB_SEARCH_LINKUP_API_KEY' },
      'deepseek.default': { provider_id: 'deepseek', env: 'NB_SEARCH_DEEPSEEK_API_KEY' }, 'valyu.default': { provider_id: 'valyu', env: 'NB_SEARCH_VALYU_API_KEY' },
      'kagi.default': { provider_id: 'kagi', env: 'NB_SEARCH_KAGI_API_KEY' }, 'bocha.default': { provider_id: 'bocha', env: 'NB_SEARCH_BOCHA_API_KEY' },
      'context7.default': { provider_id: 'context7', env: 'NB_SEARCH_CONTEXT7_API_KEY' }, 'zhipu.default': { provider_id: 'zhipu', env: 'NB_SEARCH_ZHIPU_API_KEY' },
      'github.default': { provider_id: 'github', env: 'NB_SEARCH_GITHUB_TOKEN' },
      'parallel.default': { provider_id: 'parallel', env: 'NB_SEARCH_PARALLEL_API_KEY' }, 'openai-compatible.default': { provider_id: 'openai-compatible', env: 'NB_SEARCH_OAC_API_KEY' },
      'grok.default': { provider_id: 'grok', env: 'NB_SEARCH_GROK_API_KEY' }, 'grok-multi-agent.default': { provider_id: 'grok-multi-agent', env: 'NB_SEARCH_GROK_API_KEY' },
      'grok-research.default': { provider_id: 'grok-research', env: 'NB_SEARCH_GROK_RESEARCH_API_KEY' },
    },
    lanes: {
      'exa.search': { provider_instance_id: 'exa.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['exa'] },
      'exa.synthesis': { provider_instance_id: 'exa.default', operation_id: 'synthesis', latency: 'medium', cost: 'expensive' },
      'exa.contents': { provider_instance_id: 'exa.default', operation_id: 'contents', latency: 'fast', cost: 'cheap' },
      'tavily.search': { provider_instance_id: 'tavily.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['tavily'] },
      'tavily.synthesis': { provider_instance_id: 'tavily.default', operation_id: 'synthesis', latency: 'medium', cost: 'cheap' },
      'tavily.crawl': { provider_instance_id: 'tavily.default', operation_id: 'crawl', latency: 'slow', cost: 'cheap' },
      'tavily.research': { provider_instance_id: 'tavily.default', operation_id: 'research', latency: 'slow', cost: 'expensive' },
      'tavily.extract': { provider_instance_id: 'tavily.default', operation_id: 'extract', latency: 'fast', cost: 'cheap' },
      'keenable.search': { provider_instance_id: 'keenable.default', operation_id: 'search', latency: 'fast', cost: 'free', evidence_groups: ['keenable'] },
      'keenable.fetch': { provider_instance_id: 'keenable.default', operation_id: 'fetch', latency: 'fast', cost: 'free' },
      'tinyfish.search': { provider_instance_id: 'tinyfish.default', operation_id: 'search', latency: 'fast', cost: 'free', evidence_groups: ['tinyfish'] },
      'tinyfish.fetch': { provider_instance_id: 'tinyfish.default', operation_id: 'fetch', latency: 'medium', cost: 'free' },
      'perplexity.search': { provider_instance_id: 'perplexity.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['perplexity'] },
      'perplexity.context': { provider_instance_id: 'perplexity.default', operation_id: 'context', latency: 'medium', cost: 'cheap' },
      'octen.search': { provider_instance_id: 'octen.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['octen'] },
      'octen.extract': { provider_instance_id: 'octen.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
      'serper.search': { provider_instance_id: 'serper.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['serper'] },
      'serper.news': { provider_instance_id: 'serper.default', operation_id: 'news', latency: 'fast', cost: 'cheap', evidence_groups: ['serper'] },
      'serper.scrape': { provider_instance_id: 'serper.default', operation_id: 'scrape', latency: 'medium', cost: 'cheap' },
      'nimble.search': { provider_instance_id: 'nimble.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['nimble'] },
      'nimble.extract': { provider_instance_id: 'nimble.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
      'you.search': { provider_instance_id: 'you.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['you'] },
      'you.extract': { provider_instance_id: 'you.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
      'linkup.search': { provider_instance_id: 'linkup.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['linkup'] },
      'linkup.fetch': { provider_instance_id: 'linkup.default', operation_id: 'fetch', latency: 'medium', cost: 'cheap' },
      'deepseek.search': { provider_instance_id: 'deepseek.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['deepseek'] },
      'deepseek.fetch': { provider_instance_id: 'deepseek.default', operation_id: 'fetch', latency: 'fast', cost: 'cheap' },
      'valyu.search': { provider_instance_id: 'valyu.default', operation_id: 'search', latency: 'medium', cost: 'cheap', evidence_groups: ['valyu'] },
      'valyu.contents': { provider_instance_id: 'valyu.default', operation_id: 'contents', latency: 'medium', cost: 'cheap' },
      'kagi.search': { provider_instance_id: 'kagi.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['kagi'] },
      'kagi.extract': { provider_instance_id: 'kagi.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
      'bocha.search': { provider_instance_id: 'bocha.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['bocha'] },
      'hackernews.search': { provider_instance_id: 'hackernews.default', operation_id: 'search', latency: 'fast', cost: 'free', evidence_groups: ['hackernews'] },
      'wikipedia.search': { provider_instance_id: 'wikipedia.default', operation_id: 'search', latency: 'fast', cost: 'free', evidence_groups: ['wikipedia'] },
      'context7.docs': { provider_instance_id: 'context7.default', operation_id: 'docs', latency: 'medium', cost: 'cheap' },
      'zhipu.search': { provider_instance_id: 'zhipu.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['zhipu'] },
      'github.repositories': { provider_instance_id: 'github.default', operation_id: 'repositories', latency: 'fast', cost: 'free', evidence_groups: ['github'] },
      'duckduckgo.search': { provider_instance_id: 'duckduckgo.default', operation_id: 'search', latency: 'medium', cost: 'free', evidence_groups: ['duckduckgo'] },
      'parallel.search': { provider_instance_id: 'parallel.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['parallel'] },
      'parallel.extract': { provider_instance_id: 'parallel.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
      'searxng.search': { provider_instance_id: 'searxng.default', operation_id: 'search', latency: 'medium', cost: 'free', evidence_groups: ['searxng'] },
      'oac.synthesis': { provider_instance_id: 'openai-compatible.default', operation_id: 'synthesis', latency: 'slow', cost: 'expensive' },
      'oac.fetch': { provider_instance_id: 'openai-compatible.default', operation_id: 'fetch', latency: 'slow', cost: 'expensive' },
      'jina.reader': { provider_instance_id: 'jina-reader.default', operation_id: 'reader', latency: 'medium', cost: 'free' },
      'firecrawl.search': { provider_instance_id: 'firecrawl.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['firecrawl'] },
      'firecrawl.scrape': { provider_instance_id: 'firecrawl.default', operation_id: 'scrape', latency: 'medium', cost: 'cheap' },
      'grok.synthesis': { provider_instance_id: 'grok.default', operation_id: 'synthesis', latency: 'slow', cost: 'expensive' },
      'grok.x-synthesis': { provider_instance_id: 'grok.default', operation_id: 'x-synthesis', latency: 'slow', cost: 'expensive' },
      'brave.search': { provider_instance_id: 'brave.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['brave'] },
      'brave.llm-context': { provider_instance_id: 'brave.default', operation_id: 'llm-context', latency: 'fast', cost: 'cheap', evidence_groups: ['brave'] },
      'gma.research': { provider_instance_id: 'grok-multi-agent.default', operation_id: 'research', latency: 'slow', cost: 'expensive' },
      'grok.research': { provider_instance_id: 'grok-research.default', operation_id: 'research', latency: 'slow', cost: 'expensive' },
      'grok.x-research': { provider_instance_id: 'grok-research.default', operation_id: 'x-research', latency: 'slow', cost: 'expensive' },
      'direct.fetch': { provider_instance_id: 'direct-http.default', operation_id: 'fetch', latency: 'fast', cost: 'free' },
      'direct.local': { provider_instance_id: 'direct-http.default', operation_id: 'local', latency: 'fast', cost: 'free' },
      'wayback.fetch': { provider_instance_id: 'wayback.default', operation_id: 'fetch', latency: 'medium', cost: 'free' },
      'browser.render': { provider_instance_id: 'browser-render.default', operation_id: 'render', latency: 'slow', cost: 'free' },
    },
    defaults: { search_lane: 'duckduckgo.search', fetch_chain: [{ input_kind: 'url', pipelines: ['direct.fetch', 'jina.reader'] }, { input_kind: 'inline_text', pipelines: ['direct.local'] }, { input_kind: 'inline_bytes', pipelines: ['direct.local'] }, { input_kind: 'file', pipelines: ['direct.local'] }] }, presets: {}, fetch: { file_scopes: [], routing: { enabled: true, builtin_enabled: true, disabled_builtin_rules: [], rules: [] } },
    execution: { max_provider_calls: 64, max_concurrency: 8, retry_count: 1, search_timeout_ms: DEFAULT_SEARCH_TIMEOUT_MS, fetch_timeout_ms: 60_000, max_inline_bytes: 16 * 1024 * 1024, fetch: { max_source_bytes: 2 * 1024 * 1024, max_response_bytes: 2 * 1024 * 1024, max_content_chars: 200_000, max_redirects: 5, quality: { min_content_chars: 0, blocked_markers: [] } } },
  };
}
export function resolveConfiguration(options: ResolveConfigurationOptions = {}): ResolvedConfiguration {
  const env = options.env ?? process.env; const cwd = resolve(options.cwd ?? process.cwd()); const userHome = resolve(options.homeDirectory ?? homedir());
  const home = resolve(cwd, nonempty(env['NB_SEARCH_HOME']) ?? resolve(userHome, '.nb-search')); const canonicalPath = resolve(cwd, nonempty(env['NB_SEARCH_CONFIG']) ?? resolve(home, 'config.json'));
  const compat = resolveCompatMode(options.compat, env);
  const readWarnings: ConfigurationWarning[] = [];
  const canonical = existsSync(canonicalPath) ? readPatch(canonicalPath, compat, readWarnings) : undefined;
  const resolved = resolveCapturedConfiguration({ home, canonicalPath, canonical }, { ...options, compat });
  return readWarnings.length === 0 ? resolved : { ...resolved, warnings: [...readWarnings, ...resolved.warnings] };
}
/** Internal pure resolution seam: preserves source precedence without a second disk read. */
export function resolveCapturedConfiguration(captured: { home: string; canonicalPath: string; canonical: CanonicalConfigPatch | undefined }, options: ResolveConfigurationOptions = {}): ResolvedConfiguration {
  const env = options.env ?? process.env; const { home, canonicalPath, canonical } = captured;
  const compat = resolveCompatMode(options.compat, env);
  const warnings: ConfigurationWarning[] = [];
  const defaults = defaultConfiguration(home); const sources: CanonicalConfigPatch[] = [defaults]; let explicitSearchTimeout = false;
  const moduleBases = new Map<string, string>();
  const cwd = resolve(options.cwd ?? process.cwd());
  const addSource = (source: CanonicalConfigPatch, base = cwd): void => {
    const timeout = sourceSearchTimeout(source); if (timeout !== undefined) explicitSearchTimeout = timeout !== null;
    for (const [id, instance] of Object.entries(source.provider_instances ?? {})) {
      if (typeof instance?.options?.['module'] === 'string') moduleBases.set(id, base);
    }
    sources.push(normalizeSearchTimeoutClear(source, defaults.execution));
  };
  if (canonical !== undefined) addSource(parseConfigPatch(canonical, 'canonical configuration', { compat, warnings }), dirname(canonicalPath)); else if (nonempty(env['NB_SEARCH_CONFIG']) !== undefined) throw new NbSearchError('CONFIGURATION_ERROR', 'The explicitly selected canonical configuration was not found.');
  addSource(environmentPatch(env)); if (options.config !== undefined) addSource(parseConfigPatch(options.config, 'host configuration', { compat, warnings })); if (options.overrides !== undefined) addSource(parseConfigPatch(options.overrides, 'runtime overrides', { compat, warnings }));
  let merged: unknown = {}; for (const source of sources) merged = mergeValue(merged, source); const parsed = parseResolvedConfig(merged, { compat, warnings });
  // Freeze resolved module locations, not worker-dependent relative paths.
  const config: CanonicalConfig = { ...parsed, provider_instances: Object.fromEntries(Object.entries(parsed.provider_instances).map(([id, instance]) => {
    const module = instance.options['module'];
    return [id, instance.provider_id === 'script' && typeof module === 'string' && module.trim() !== ''
      ? { ...instance, options: { ...instance.options, module: resolve(moduleBases.get(id) ?? cwd, module) } } : instance];
  })) };
  const fingerprint = stableFingerprint(config); return bindCapturedConfiguration({ config, config_revision: `config-4-${fingerprint.slice(0, 16)}`, config_fingerprint: fingerprint, secret_bindings: new Map(), canonical_path: canonicalPath, explicit_search_timeout_ms: explicitSearchTimeout, compat, warnings }, env);
}
export function environmentPatch(env: NodeJS.ProcessEnv): CanonicalConfigPatch {
  const provider_instances: Record<string, Record<string, unknown>> = {};
  const set = (id: string, key: string, value: unknown): void => { if (value !== undefined) (provider_instances[id] ??= {})[key] = value; };
  const setSplit = (id: string, prefix: string): void => {
    set(id, 'base_url', nonempty(env[`NB_SEARCH_${prefix}_BASE_URL`]));
    set(id, 'search_base_url', nonempty(env[`NB_SEARCH_${prefix}_SEARCH_BASE_URL`]));
    set(id, 'fetch_base_url', nonempty(env[`NB_SEARCH_${prefix}_FETCH_BASE_URL`]));
    set(id, 'auth_mode', nonempty(env[`NB_SEARCH_${prefix}_AUTH_MODE`]));
  };
  set('jina-reader.default', 'base_url', nonempty(env['NB_SEARCH_JINA_BASE_URL']));
  for (const [id, prefix] of [
    ['exa.default', 'EXA'], ['tavily.default', 'TAVILY'], ['firecrawl.default', 'FIRECRAWL'],
    ['brave.default', 'BRAVE'], ['keenable.default', 'KEENABLE'], ['tinyfish.default', 'TINYFISH'], ['parallel.default', 'PARALLEL'],
    ['perplexity.default', 'PERPLEXITY'], ['octen.default', 'OCTEN'], ['serper.default', 'SERPER'], ['nimble.default', 'NIMBLE'],
    ['you.default', 'YOU'], ['linkup.default', 'LINKUP'], ['deepseek.default', 'DEEPSEEK'], ['valyu.default', 'VALYU'],
    ['kagi.default', 'KAGI'], ['bocha.default', 'BOCHA'],
  ] as const) {
    setSplit(id, prefix);
  }
  set('hackernews.default', 'base_url', nonempty(env['NB_SEARCH_HACKERNEWS_BASE_URL']));
  set('wikipedia.default', 'base_url', nonempty(env['NB_SEARCH_WIKIPEDIA_BASE_URL']));
  set('zhipu.default', 'base_url', nonempty(env['NB_SEARCH_ZHIPU_BASE_URL'])); set('searxng.default', 'base_url', nonempty(env['NB_SEARCH_SEARXNG_BASE_URL'])); set('openai-compatible.default', 'base_url', nonempty(env['NB_SEARCH_OAC_BASE_URL'])); set('grok.default', 'base_url', nonempty(env['NB_SEARCH_GROK_BASE_URL'])); set('grok-multi-agent.default', 'base_url', nonempty(env['NB_SEARCH_GROK_MULTI_AGENT_BASE_URL'])); set('grok-research.default', 'base_url', nonempty(env['NB_SEARCH_GROK_RESEARCH_BASE_URL']));
  const oacModel = nonempty(env['NB_SEARCH_OAC_MODEL']); if (oacModel !== undefined) set('openai-compatible.default', 'options', { model: oacModel });
  const grokModel = nonempty(env['NB_SEARCH_GROK_MODEL']); if (grokModel !== undefined) set('grok.default', 'options', { model: grokModel });
  const gmaModel = nonempty(env['NB_SEARCH_GROK_MULTI_AGENT_MODEL']); if (gmaModel !== undefined) set('grok-multi-agent.default', 'options', { model: gmaModel });
  return { ...(Object.keys(provider_instances).length === 0 ? {} : { provider_instances }), ...(nonempty(env['NB_SEARCH_JOBS_ROOT']) === undefined ? {} : { jobs_root: nonempty(env['NB_SEARCH_JOBS_ROOT']) }), ...(integer(env['NB_SEARCH_RETENTION_HOURS'], 'NB_SEARCH_RETENTION_HOURS') === undefined ? {} : { retention_hours: integer(env['NB_SEARCH_RETENTION_HOURS'], 'NB_SEARCH_RETENTION_HOURS') }), ...(nonempty(env['NB_SEARCH_LOG_LEVEL']) === undefined ? {} : { log_level: nonempty(env['NB_SEARCH_LOG_LEVEL']) as CanonicalConfig['log_level'] }) };
}
function readPatch(path: string, compat: ConfigCompatMode, warnings: ConfigurationWarning[]): CanonicalConfigPatch { try { return parseConfigPatch(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown, 'canonical configuration', { compat, warnings }); } catch (error) { if (error instanceof NbSearchError) throw error; throw new NbSearchError('CONFIGURATION_ERROR', 'Canonical configuration is invalid.'); } }
function sourceSearchTimeout(source: CanonicalConfigPatch): number | null | undefined { return source.execution === null ? null : source.execution?.search_timeout_ms; }
function normalizeSearchTimeoutClear(source: CanonicalConfigPatch, defaults: ExecutionConfig): CanonicalConfigPatch {
  if (source.execution === null) return { ...source, execution: structuredClone(defaults) };
  if (source.execution?.search_timeout_ms !== null) return source;
  return { ...source, execution: { ...source.execution, search_timeout_ms: defaults.search_timeout_ms } };
}
export function mergeValue(base: unknown, patch: unknown): unknown {
  return mergeValueAt(base, patch, [], false);
}
function mergeValueAt(base: unknown, patch: unknown, path: readonly string[], inCustomHttpOptions: boolean): unknown {
  if (patch === null) return undefined;
  if (Array.isArray(patch) || typeof patch !== 'object') return patch;
  const result: Record<string, unknown> = isRecord(base) ? structuredClone(base) : {};
  const isProviderInstanceNode = path.length === 2 && path[0] === 'provider_instances';
  const resolvedProviderId = isProviderInstanceNode
    ? (typeof (patch as Record<string, unknown>)['provider_id'] === 'string'
      ? (patch as Record<string, unknown>)['provider_id']
      : isRecord(base) && typeof base['provider_id'] === 'string'
        ? base['provider_id']
        : undefined)
    : undefined;
  const isCustomHttpOptionsNode = inCustomHttpOptions && path.length === 3 && path[2] === 'options';
  const isCustomHttpOpNode = inCustomHttpOptions && path.length === 4 && (path[3] === 'search' || path[3] === 'fetch');
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isCustomHttpOptionsNode && key === 'auth') {
      if (value === null) delete result[key];
      else result[key] = structuredClone(value);
      continue;
    }
    if (isCustomHttpOpNode && key === 'body') {
      result[key] = structuredClone(value);
      continue;
    }
    if (value === null) delete result[key];
    else {
      const nextCustomHttp = inCustomHttpOptions || (isProviderInstanceNode && key === 'options' && resolvedProviderId === 'custom-http');
      result[key] = mergeValueAt(result[key], value, [...path, key], nextCustomHttp);
    }
  }
  return result;
}
function integer(value: string | undefined, name: string): number | undefined { const raw = nonempty(value); if (raw === undefined) return undefined; const parsed = Number(raw); if (!Number.isSafeInteger(parsed)) throw new NbSearchError('CONFIGURATION_ERROR', `${name} must be an integer.`); return parsed; }
function nonempty(value: string | undefined): string | undefined { const item = value?.trim(); return item === '' ? undefined : item }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }

/** Refreshes credential grants from a captured host environment without merging configuration again. */
export function bindCapturedConfiguration(resolved: ResolvedConfiguration, env: NodeJS.ProcessEnv): ResolvedConfiguration {
  const secrets = new Map<string, SecretBinding>();
  for (const [slotId, slot] of Object.entries(resolved.config.credential_slots)) { const raw = nonempty(env[slot.env]); if (raw !== undefined) { const values = parseCredentialKeys(raw); secrets.set(slotId, { credential_slot_id: slotId, provider_id: slot.provider_id, value: values[0]!, values, worker_grant: { kind: 'environment', name: slot.env } }); } }
  return { ...resolved, secret_bindings: secrets };
}
