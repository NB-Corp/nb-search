import { z } from 'zod';
import type { ProviderInstanceConfig } from './config-schema.ts';
import { stableFingerprint } from './config-schema.ts';
import type { SecretBinding } from './config-sources.ts';
import { BrowserRenderProvider, playwrightBrowserRenderIo, type BrowserRenderIo } from './browser-render.ts';
import { NbSearchError } from './errors.ts';
import { ExaContentsFetchProvider, FirecrawlScrapeFetchProvider, JinaReaderFetchProvider, TavilyExtractFetchProvider, WaybackFetchProvider } from './fetch-providers.ts';
import { DirectFetchProvider, type DirectFetchIo } from './fetch-security.ts';
import { LocalFetchProvider } from './fetch-sources.ts';
import { BRAVE_ORIGIN, KEENABLE_ORIGIN, PARALLEL_ORIGIN, TINYFISH_FETCH_ORIGIN, TINYFISH_SEARCH_ORIGIN } from './provider-origins.ts';
import { getProviderMetadata } from './provider-metadata.ts';
import { BraveLlmContextProvider, BraveSearchProvider } from './providers/brave.ts';
import { bochaRegistration } from './providers/bocha.ts';
import { Context7DocsProvider } from './providers/context7.ts';
import { customHttpRegistration } from './providers/custom-http.ts';
import { deepseekRegistration } from './providers/deepseek.ts';
import { DuckDuckGoSearchProvider } from './providers/duckduckgo.ts';
import { FirecrawlSearchProvider } from './providers/firecrawl-search.ts';
import { GitHubRepositoriesProvider } from './providers/github.ts';
import { GrokResearchProvider, validateGrokResearchEffort, validateGrokResearchMaxTurns, validateGrokResearchProfile, type GrokResearchEffort, type GrokResearchProfile } from './providers/grok-research.ts';
import { GrokResponsesProvider, resolveGrokResponsesUrl } from './providers/grok-responses.ts';
import { hackernewsRegistration } from './providers/hackernews.ts';
import { deepFreeze, resolveOperationAuthMode, resolveOperationBaseUrl, validateEndpointBaseUrl } from './providers/http-adapter.ts';
import { kagiRegistration } from './providers/kagi.ts';
import { KeenableFetchProvider, KeenableSearchProvider, canUseKeenablePublicMode, validateKeenableOptions } from './providers/keenable.ts';
import { linkupRegistration } from './providers/linkup.ts';
import { nimbleRegistration } from './providers/nimble.ts';
import { octenRegistration } from './providers/octen.ts';
import { OpenAiCompatibleFetchProvider, OpenAiCompatibleSynthesisProvider, validateOpenAiCompatibleBaseUrl, validateOpenAiCompatibleFallbackModels, validateOpenAiCompatibleModel } from './providers/openai-compatible.ts';
import { ParallelExtractFetchProvider, ParallelSearchProvider, validateParallelOptions } from './providers/parallel.ts';
import { perplexityRegistration } from './providers/perplexity.ts';
import { SearxngSearchProvider, validateSearxngBaseUrl } from './providers/searxng.ts';
import { serperRegistration } from './providers/serper.ts';
import { TinyFishFetchProvider, TinyFishSearchProvider, validateTinyFishOptions } from './providers/tinyfish.ts';
import { valyuRegistration } from './providers/valyu.ts';
import { wikipediaRegistration } from './providers/wikipedia.ts';
import { youRegistration } from './providers/you.ts';
import { ZhipuSearchProvider } from './providers/zhipu.ts';
import { ZhihuProvider, validateZhihuOptions, type ZhihuOptions } from './providers/zhihu.ts';
import { scriptRegistration } from './providers/script.ts';
import { ExaProvider, ExaResearchLightProvider, GrokMultiAgentProvider, TavilyAnswerProvider, TavilyCrawlProvider, TavilyProvider, TavilyResearchProvider, resolveGmaOptions, resolveGmaUrl, validateGrokModel, validateProviderBaseUrl, validateSearchPath } from './providers.ts';
import type { HttpTransport } from './transport.ts';
import type { FetchOperationDescriptor, FetchProvider, JsonValue, ProviderId, QueryOperationDescriptor, QueryProvider, QueryProviderValue } from './types.ts';

export const REGISTRY_SCHEMA_VERSION = '1' as const;
export interface ProviderDescriptor { provider_id: ProviderId; adapter_version: string; query_operations: readonly QueryOperationDescriptor[]; fetch_operations: readonly FetchOperationDescriptor[]; activation: { credential: 'required' | 'none'; endpoint: 'required' | 'optional' | 'none' }; option_keys: readonly string[] }
export interface ProviderFactoryContext { instance_id: string; instance: ProviderInstanceConfig; credential?: SecretBinding; transports: { http: HttpTransport }; clock: () => Date }
export interface ProviderPorts { query: Readonly<Record<string, QueryProvider>>; fetch: Readonly<Record<string, FetchProvider>> }
export interface ProviderRegistration { descriptor: ProviderDescriptor; validate?(instanceId: string, instance: ProviderInstanceConfig): void; create(context: ProviderFactoryContext): ProviderPorts }
interface RegisteredProvider { registration: ProviderRegistration; built_in: boolean }
export class ProviderRegistry {
  private readonly registrations = new Map<ProviderId, RegisteredProvider>();
  constructor(builtIns: readonly ProviderRegistration[] = [], custom: readonly ProviderRegistration[] = []) { for (const item of builtIns) this.register(item, true); for (const item of custom) this.register(item, false); }
  private register(registration: ProviderRegistration, builtIn: boolean): void { validateRegistration(registration); const descriptor = deepFreeze(structuredClone(registration.descriptor)); const canonical: ProviderRegistration = Object.freeze({ descriptor, ...(registration.validate === undefined ? {} : { validate: registration.validate }), create: registration.create }); const id = descriptor.provider_id; if (this.registrations.has(id)) throw new NbSearchError('CONFIGURATION_ERROR', `Provider ${id} is registered more than once.`); this.registrations.set(id, { registration: canonical, built_in: builtIn }); }
  descriptor(providerId: ProviderId): ProviderDescriptor | undefined { return this.registrations.get(providerId)?.registration.descriptor }
  requireDescriptor(providerId: ProviderId): ProviderDescriptor { const descriptor = this.descriptor(providerId); if (descriptor === undefined) throw new NbSearchError('LANE_NOT_REGISTERED', `Provider ${providerId} is not registered.`); return descriptor }
  isBuiltIn(providerId: ProviderId): boolean { return this.registrations.get(providerId)?.built_in === true }
  descriptors(): readonly ProviderDescriptor[] { return [...this.registrations.values()].map((item) => item.registration.descriptor).sort((a, b) => a.provider_id.localeCompare(b.provider_id)); }
  validateAuthModes(instanceId: string, instance: ProviderInstanceConfig): void {
    const metadata = getProviderMetadata(instance.provider_id);
    if (metadata === undefined) return;
    for (const [field, mode] of [
      ['auth_mode', instance.auth_mode],
      ['search_auth_mode', instance.search_auth_mode],
      ['fetch_auth_mode', instance.fetch_auth_mode],
    ] as const) {
      if (mode === undefined || mode === 'auto') continue;
      if (!metadata.supported_auth_modes.includes(mode)) {
        throw new NbSearchError('CONFIGURATION_ERROR', `Provider instance ${instanceId} (${instance.provider_id}) does not support ${field} "${mode}".`);
      }
    }
  }
  create(instanceId: string, instance: ProviderInstanceConfig, context: Omit<ProviderFactoryContext, 'instance_id' | 'instance'>): ProviderPorts {
    const item = this.registrations.get(instance.provider_id);
    if (item === undefined) throw new NbSearchError('LANE_NOT_REGISTERED', `Provider ${instance.provider_id} is not registered.`);
    if (item.registration.descriptor.activation.endpoint === 'none' && (instance.base_url !== undefined || instance.search_base_url !== undefined || instance.fetch_base_url !== undefined)) {
      throw new NbSearchError('CONFIGURATION_ERROR', `Provider instance ${instanceId} (${instance.provider_id}) does not accept custom base URLs.`);
    }
    this.validateAuthModes(instanceId, instance);
    const credential = context.credential;
    if (credential !== undefined && (credential.provider_id !== instance.provider_id || credential.credential_slot_id !== instance.credential_slot_id)) throw new NbSearchError('CONFIGURATION_ERROR', `Credential binding for provider instance ${instanceId} does not match the provider.`);
    item.registration.validate?.(instanceId, instance);
    return item.registration.create({ ...context, instance_id: instanceId, instance });
  }
  operation(providerId: ProviderId, operationId: string): QueryOperationDescriptor | undefined { return this.descriptor(providerId)?.query_operations.find((item) => item.operation_id === operationId) }
  fetchOperation(providerId: ProviderId, operationId: string): FetchOperationDescriptor | undefined { return this.descriptor(providerId)?.fetch_operations.find((item) => item.operation_id === operationId) }
  operationFingerprint(providerId: ProviderId, operationId: string): string { const descriptor = this.requireDescriptor(providerId); const operation = descriptor.query_operations.find((item) => item.operation_id === operationId) ?? descriptor.fetch_operations.find((item) => item.operation_id === operationId); if (operation === undefined) throw new NbSearchError('LANE_NOT_REGISTERED', `Operation ${providerId}:${operationId} is not registered.`); return stableFingerprint({ registry_schema: REGISTRY_SCHEMA_VERSION, provider_id: providerId, adapter_version: descriptor.adapter_version, operation }); }
}

const DESCRIPTOR_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;
const stableIdSchema = z.string().regex(DESCRIPTOR_ID);
const queryOutputSchema = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('results'), schema_id: z.literal('nb-search.results@1') }).strict(),
  z.object({ channel: z.literal('typed'), schema_id: stableIdSchema }).strict(),
]);
const queryOperationSchema = z.object({
  operation_id: stableIdSchema,
  output: queryOutputSchema,
  built_in_async: z.boolean(),
  async_only: z.boolean().optional(),
}).strict().superRefine((operation, context) => {
  if (operation.async_only === true && !operation.built_in_async) {
    context.addIssue({ code: 'custom', path: ['async_only'], message: 'async_only requires built_in_async' });
  }
});
const fetchStageSchema = z.object({
  id: stableIdSchema,
  role: z.enum(['acquire', 'extract', 'convert', 'reader']),
}).strict();
const fetchOperationSchema = z.object({
  operation_id: stableIdSchema,
  schema_id: z.literal('nb-search.fetch@1'),
  input_kinds: z.array(z.enum(['url', 'inline_text', 'inline_bytes', 'file'])),
  media_types: z.array(z.string().min(1)),
  representations: z.array(z.enum(['markdown', 'text'])),
  execution_modes: z.array(z.enum(['sync', 'async'])),
  egress: z.enum(['none', 'url', 'content']),
  stages: z.array(fetchStageSchema),
}).strict();
const providerDescriptorSchema = z.object({
  provider_id: stableIdSchema,
  adapter_version: stableIdSchema,
  query_operations: z.array(queryOperationSchema),
  fetch_operations: z.array(fetchOperationSchema),
  activation: z.object({
    credential: z.enum(['required', 'none']),
    endpoint: z.enum(['required', 'optional', 'none']),
  }).strict(),
  option_keys: z.array(stableIdSchema),
}).strict().superRefine((descriptor, context) => {
  if (new Set(descriptor.option_keys).size !== descriptor.option_keys.length) {
    context.addIssue({ code: 'custom', path: ['option_keys'], message: 'option_keys must be unique' });
  }
  const operationIds = new Set<string>();
  for (const op of [...descriptor.query_operations, ...descriptor.fetch_operations]) {
    if (operationIds.has(op.operation_id)) {
      context.addIssue({ code: 'custom', path: ['operation_id'], message: 'duplicate operation_id' });
    }
    operationIds.add(op.operation_id);
  }
});

function validateRegistration(registration: ProviderRegistration): void {
  if (registration === null || typeof registration !== 'object' || typeof registration.create !== 'function') {
    throw invalidDescriptor();
  }
  const parsed = providerDescriptorSchema.safeParse(registration.descriptor);
  if (!parsed.success) throw invalidDescriptor();
}
function invalidDescriptor(): NbSearchError { return new NbSearchError('CONFIGURATION_ERROR', 'Provider registration descriptor is invalid.'); }

export function builtInProviderRegistrations(directIo?: DirectFetchIo, fallbackTransport?: HttpTransport): readonly ProviderRegistration[] { return registrationsWithFetchIo(directIo, playwrightBrowserRenderIo, fallbackTransport); }
export function builtInProviderRegistrationsForInternalTest(testDirectIo?: DirectFetchIo, testBrowserIo: BrowserRenderIo = playwrightBrowserRenderIo, fallbackTransport?: HttpTransport): readonly ProviderRegistration[] { return registrationsWithFetchIo(testDirectIo, testBrowserIo, fallbackTransport); }
function registrationsWithFetchIo(directIo: DirectFetchIo | undefined, browserIo: BrowserRenderIo, fallbackTransport: HttpTransport | undefined): readonly ProviderRegistration[] {
  return [
    directRegistration(directIo), waybackRegistration(directIo), browserRegistration(browserIo), jinaRegistration(fallbackTransport),
    exaRegistration, tavilyRegistration, firecrawlRegistration, braveRegistration, keenableRegistration, tinyfishRegistration,
    perplexityRegistration, octenRegistration, serperRegistration, nimbleRegistration, youRegistration, linkupRegistration,
    deepseekRegistration, valyuRegistration, kagiRegistration, bochaRegistration, hackernewsRegistration, wikipediaRegistration,
    context7Registration, zhipuRegistration, zhihuRegistration, githubRegistration, duckduckgoRegistration, parallelRegistration,
    searxngRegistration, openAiCompatibleRegistration, grokRegistration, grokResearchRegistration, gmaRegistration, scriptRegistration, customHttpRegistration,
  ];
}
const urlStages = [{ id: 'remote.acquire', role: 'acquire' as const }, { id: 'content.extract', role: 'extract' as const }];
const remoteFetch = (operation_id: string): FetchOperationDescriptor => ({ operation_id, schema_id: 'nb-search.fetch@1', input_kinds: ['url'], media_types: ['text/html', 'text/plain', 'text/markdown'], representations: ['markdown', 'text'], execution_modes: ['sync'], egress: 'url', stages: urlStages });
function directRegistration(io: DirectFetchIo | undefined): ProviderRegistration { return { descriptor: { provider_id: 'direct-http', adapter_version: '1-kiki-approved-identity-2', query_operations: [], fetch_operations: [{ ...remoteFetch('fetch'), execution_modes: ['sync', 'async'], media_types: ['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown', 'text/x-markdown', 'application/json', 'application/ld+json', 'application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml'], stages: [{ id: 'direct.http', role: 'acquire' }, { id: 'html.text', role: 'extract' }] }, { operation_id: 'local', schema_id: 'nb-search.fetch@1', input_kinds: ['inline_text', 'inline_bytes', 'file'], media_types: ['text/html', 'text/plain', 'text/markdown'], representations: ['markdown', 'text'], execution_modes: ['sync', 'async'], egress: 'none', stages: [{ id: 'local.acquire', role: 'acquire' }, { id: 'html.text', role: 'extract' }] }], activation: { credential: 'none', endpoint: 'none' }, option_keys: [] }, validate: (id, instance) => validateKnownOptions(id, instance, []), create: () => ({ query: {}, fetch: { fetch: new DirectFetchProvider(io), local: new LocalFetchProvider() } }) }; }
function waybackRegistration(directIo: DirectFetchIo | undefined): ProviderRegistration { return { descriptor: { provider_id: 'wayback', adapter_version: '1', query_operations: [], fetch_operations: [{ ...remoteFetch('fetch'), media_types: ['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown'], stages: [{ id: 'wayback.lookup', role: 'acquire' }, { id: 'wayback.snapshot', role: 'acquire' }, { id: 'html.text', role: 'extract' }] }], activation: { credential: 'none', endpoint: 'none' }, option_keys: [] }, validate: (id, instance) => validateKnownOptions(id, instance, []), create: (context) => ({ query: {}, fetch: { fetch: new WaybackFetchProvider({ transport: context.transports.http, ...(directIo === undefined ? {} : { directIo }) }) } }) }; }
function browserRegistration(io: BrowserRenderIo): ProviderRegistration { return { descriptor: { provider_id: 'browser-render', adapter_version: '1', query_operations: [], fetch_operations: [{ operation_id: 'render', schema_id: 'nb-search.fetch@1', input_kinds: ['url'], media_types: ['text/html', 'application/xhtml+xml', 'text/plain'], representations: ['markdown', 'text'], execution_modes: ['async'], egress: 'url', stages: [{ id: 'browser.chromium', role: 'acquire' }, { id: 'html.text', role: 'extract' }] }], activation: { credential: 'none', endpoint: 'none' }, option_keys: [] }, validate: (id, instance) => validateKnownOptions(id, instance, []), create: () => ({ query: {}, fetch: io.available ? { render: new BrowserRenderProvider(io) } : {} as Readonly<Record<string, FetchProvider>> }) }; }
function jinaRegistration(fallbackTransport: HttpTransport | undefined): ProviderRegistration {
  return {
    descriptor: { provider_id: 'jina-reader', adapter_version: '1', query_operations: [], fetch_operations: [{ ...remoteFetch('reader'), stages: [{ id: 'jina.reader', role: 'reader' }] }], activation: { credential: 'none', endpoint: 'optional' }, option_keys: [] },
    validate(id, instance) { validateKnownOptions(id, instance, []); validateConfiguredBaseUrls(instance); },
    create(context) {
      const baseUrl = context.instance.fetch_base_url ?? context.instance.base_url;
      return { query: {}, fetch: { reader: new JinaReaderFetchProvider({
        transport: context.transports.http, fallbackTransport,
        apiKey: context.credential?.value, baseUrl,
      }) } };
    },
  };
}
const exaRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'exa', adapter_version: '1', query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }, { operation_id: 'synthesis', output: { channel: 'typed', schema_id: 'nb-search.synthesis@1' }, built_in_async: true }], fetch_operations: [remoteFetch('contents')], activation: { credential: 'required', endpoint: 'optional' }, option_keys: ['search_path', 'synthesis_path'] },
  validate: (id, instance) => validateRelay(id, instance, ['search_path', 'synthesis_path']),
  create(context) {
    const credential = requireCredential(context);
    const searchCommon = { ...commonOptions(context, credential, context.instance.search_base_url ?? context.instance.base_url), authMode: resolveOperationAuthMode(context.instance, 'search') };
    const fetchBaseUrl = context.instance.fetch_base_url ?? context.instance.base_url;
    const fetchAuthMode = resolveOperationAuthMode(context.instance, 'fetch');
    const searchPath = option(context.instance, 'search_path');
    const synthesisPath = option(context.instance, 'synthesis_path');
    const results = new ExaProvider({ ...searchCommon, ...(searchPath === undefined ? {} : { searchPath }) });
    const synthesis = new ExaResearchLightProvider({ ...searchCommon, ...(synthesisPath === undefined ? {} : { operationPath: synthesisPath }) });
    return {
      query: {
        search: resultsProvider(results),
        synthesis: { name: 'exa', redactions: synthesis.redactions, async execute(request) { const value = await synthesis.researchLight({ capability: 'research-light', query: request.query, retrieval_result_count: request.limit, ...(request.freshness === undefined ? {} : { freshness: request.freshness }), request_time_utc: request.request_time_utc, signal: request.signal }); return typed({ text: value.synthesis ?? '', supporting_urls: value.supporting_urls, resolved_type: value.resolved_type, citation_status: citationStatus() }); } },
      },
      fetch: { contents: new ExaContentsFetchProvider({ apiKey: credential.value, transport: context.transports.http, authMode: fetchAuthMode, ...(fetchBaseUrl === undefined ? {} : { baseUrl: fetchBaseUrl }) }) },
    };
  },
};
const tavilyRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'tavily', adapter_version: '2', query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }, { operation_id: 'synthesis', output: { channel: 'typed', schema_id: 'nb-search.synthesis@1' }, built_in_async: true }, { operation_id: 'crawl', output: { channel: 'typed', schema_id: 'nb-search.crawl@1' }, built_in_async: true }, { operation_id: 'research', output: { channel: 'typed', schema_id: 'nb-search.research@1' }, built_in_async: true }], fetch_operations: [remoteFetch('extract')], activation: { credential: 'required', endpoint: 'optional' }, option_keys: ['search_path', 'synthesis_path'] },
  validate: (id, instance) => validateRelay(id, instance, ['search_path', 'synthesis_path']),
  create(context) {
    const credential = requireCredential(context);
    const searchCommon = { ...commonOptions(context, credential, context.instance.search_base_url ?? context.instance.base_url), authMode: resolveOperationAuthMode(context.instance, 'search') };
    const fetchBaseUrl = context.instance.fetch_base_url ?? context.instance.base_url;
    const fetchAuthMode = resolveOperationAuthMode(context.instance, 'fetch');
    const searchPath = option(context.instance, 'search_path');
    const synthesisPath = option(context.instance, 'synthesis_path');
    const results = new TavilyProvider({ ...searchCommon, ...(searchPath === undefined ? {} : { searchPath }) });
    const synthesis = new TavilyAnswerProvider({ ...searchCommon, ...(synthesisPath === undefined ? {} : { operationPath: synthesisPath }) });
    const crawl = new TavilyCrawlProvider(searchCommon);
    const research = new TavilyResearchProvider(searchCommon);
    return {
      query: {
        search: resultsProvider(results),
        synthesis: { name: 'tavily', redactions: synthesis.redactions, async execute(request) { const value = await synthesis.answer({ capability: 'answer', query: request.query, limit: request.limit, ...(request.freshness === undefined ? {} : { freshness: request.freshness }), request_time_utc: request.request_time_utc, signal: request.signal }); return typed({ text: value.text ?? '', supporting_urls: value.supporting_results.map((item) => ({ url: item.url, ...(item.title === '' ? {} : { title: item.title }), source: 'provider-result' })), citation_status: citationStatus() }); } },
        crawl: { name: 'tavily', redactions: crawl.redactions, async execute(request) { return typed(await crawl.crawl({ root_url: request.query, max_pages: request.limit, signal: request.signal })); } },
        research: { name: 'tavily', redactions: research.redactions, async execute(request) { return typed({ ...await research.researchTask({ query: request.query, signal: request.signal }), citation_status: citationStatus() }); } },
      },
      fetch: { extract: new TavilyExtractFetchProvider({ apiKey: credential.value, transport: context.transports.http, authMode: fetchAuthMode, ...(fetchBaseUrl === undefined ? {} : { baseUrl: fetchBaseUrl }) }) },
    };
  },
};
const firecrawlRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'firecrawl', adapter_version: '1', query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }], fetch_operations: [remoteFetch('scrape')], activation: { credential: 'required', endpoint: 'optional' }, option_keys: [] },
  validate(id, instance) { validateKnownOptions(id, instance, []); validateConfiguredBaseUrls(instance); },
  create(context) {
    const credential = requireCredential(context);
    const searchCommon = { ...commonOptions(context, credential, context.instance.search_base_url ?? context.instance.base_url), authMode: resolveOperationAuthMode(context.instance, 'search') };
    const fetchBaseUrl = context.instance.fetch_base_url ?? context.instance.base_url;
    const fetchAuthMode = resolveOperationAuthMode(context.instance, 'fetch');
    return {
      query: { search: resultsProvider(new FirecrawlSearchProvider(searchCommon)) },
      fetch: { scrape: new FirecrawlScrapeFetchProvider({ apiKey: credential.value, transport: context.transports.http, authMode: fetchAuthMode, ...(fetchBaseUrl === undefined ? {} : { baseUrl: fetchBaseUrl }) }) },
    };
  },
};
const braveRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'brave',
    adapter_version: '2',
    query_operations: [
      { operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true },
      { operation_id: 'llm-context', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true },
    ],
    fetch_operations: [],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [],
  },
  validate(id, instance) { validateKnownOptions(id, instance, []); validateConfiguredBaseUrls(instance); },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', BRAVE_ORIGIN);
    const authMode = resolveOperationAuthMode(context.instance, 'search');
    const shared = {
      ...commonOptions(context, credential, searchBase === BRAVE_ORIGIN && context.instance.search_base_url === undefined && context.instance.base_url === undefined ? undefined : searchBase),
      authMode,
    };
    return {
      query: {
        search: resultsProvider(new BraveSearchProvider(shared)),
        'llm-context': resultsProvider(new BraveLlmContextProvider(shared)),
      },
      fetch: {},
    };
  },
};
const keenableRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'keenable',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetch('fetch')],
    activation: { credential: 'none', endpoint: 'optional' },
    option_keys: ['mode', 'client_title', 'allow_public_fallback'],
  },
  validate(id, instance) {
    validateKnownOptions(id, instance, ['mode', 'client_title', 'allow_public_fallback']);
    validateConfiguredBaseUrls(instance);
    validateKeenableOptions(instance.options);
  },
  create(context) {
    const apiKey = context.credential?.value;
    const allowPublic = context.instance.options['allow_public_fallback'] === true;
    const searchBase = context.instance.search_base_url ?? context.instance.base_url;
    const fetchBase = context.instance.fetch_base_url ?? context.instance.base_url;
    const mode = option(context.instance, 'mode');
    const clientTitle = option(context.instance, 'client_title');
    const query: Record<string, QueryProvider> = {};
    const fetch: Record<string, FetchProvider> = {};
    if (apiKey !== undefined || canUseKeenablePublicMode(searchBase ?? KEENABLE_ORIGIN, allowPublic)) {
      query['search'] = resultsProvider(new KeenableSearchProvider({
        ...(apiKey === undefined ? {} : { apiKey }),
        transport: context.transports.http,
        ...(searchBase === undefined ? {} : { baseUrl: searchBase }),
        authMode: resolveOperationAuthMode(context.instance, 'search'),
        ...(mode === undefined ? {} : { mode }),
        ...(clientTitle === undefined ? {} : { clientTitle }),
        allowPublicFallback: allowPublic,
        providerInstanceId: context.instance_id,
        ...(context.credential === undefined ? {} : { credentialSlotId: context.credential.credential_slot_id }),
        clock: context.clock,
      }));
    }
    if (apiKey !== undefined || canUseKeenablePublicMode(fetchBase ?? KEENABLE_ORIGIN, allowPublic)) {
      fetch['fetch'] = new KeenableFetchProvider({
        ...(apiKey === undefined ? {} : { apiKey }),
        transport: context.transports.http,
        ...(fetchBase === undefined ? {} : { baseUrl: fetchBase }),
        authMode: resolveOperationAuthMode(context.instance, 'fetch'),
        ...(clientTitle === undefined ? {} : { clientTitle }),
        allowPublicFallback: allowPublic,
        clock: context.clock,
      });
    }
    return { query, fetch };
  },
};
const tinyfishRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'tinyfish',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetch('fetch')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: ['purpose', 'location', 'language'],
  },
  validate(id, instance) {
    validateKnownOptions(id, instance, ['purpose', 'location', 'language']);
    validateConfiguredBaseUrls(instance);
    validateTinyFishOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', TINYFISH_SEARCH_ORIGIN);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', TINYFISH_FETCH_ORIGIN);
    const purpose = option(context.instance, 'purpose');
    const location = option(context.instance, 'location');
    const language = option(context.instance, 'language');
    return {
      query: {
        search: resultsProvider(new TinyFishSearchProvider({
          apiKey: credential.value,
          transport: context.transports.http,
          baseUrl: searchBase,
          authMode: resolveOperationAuthMode(context.instance, 'search'),
          ...(purpose === undefined ? {} : { purpose }),
          ...(location === undefined ? {} : { location }),
          ...(language === undefined ? {} : { language }),
          providerInstanceId: context.instance_id,
          credentialSlotId: credential.credential_slot_id,
          clock: context.clock,
        })),
      },
      fetch: {
        fetch: new TinyFishFetchProvider({
          apiKey: credential.value,
          transport: context.transports.http,
          baseUrl: fetchBase,
          authMode: resolveOperationAuthMode(context.instance, 'fetch'),
          clock: context.clock,
        }),
      },
    };
  },
};
const context7Registration: ProviderRegistration = {
  descriptor: { provider_id: 'context7', adapter_version: '1', query_operations: [{ operation_id: 'docs', output: { channel: 'typed', schema_id: 'nb-search.docs-context@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'none', endpoint: 'optional' }, option_keys: [] },
  validate(id, instance) { validateKnownOptions(id, instance, []); validateConfiguredBaseUrls(instance); },
  create(context) { const baseUrl = context.instance.search_base_url ?? context.instance.base_url; const provider = new Context7DocsProvider({ ...(context.credential === undefined ? {} : { apiKey: context.credential.value }), transport: context.transports.http, ...(baseUrl === undefined ? {} : { baseUrl }), clock: context.clock }); return { query: { docs: provider }, fetch: {} }; },
};
const zhipuRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'zhipu', adapter_version: '1', query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'required', endpoint: 'optional' }, option_keys: [] },
  validate(id, instance) { validateKnownOptions(id, instance, []); validateConfiguredBaseUrls(instance); },
  create(context) { const credential = requireCredential(context); const baseUrl = context.instance.search_base_url ?? context.instance.base_url; const provider = new ZhipuSearchProvider({ apiKey: credential.value, transport: context.transports.http, ...(baseUrl === undefined ? {} : { baseUrl }), clock: context.clock }); return { query: { search: resultsProvider(provider) }, fetch: {} }; },
};
const zhihuRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'zhihu', adapter_version: '1', activation: { credential: 'required', endpoint: 'optional' },
    option_keys: ['allow_paid', 'search_db', 'zhida_model', 'search_path', 'global_search_path', 'synthesis_path', 'quota_path'],
    query_operations: [
      { operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true },
      { operation_id: 'global', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true },
      { operation_id: 'synthesis', output: { channel: 'typed', schema_id: 'nb-search.synthesis@1' }, built_in_async: true },
    ], fetch_operations: [],
  },
  validate(_id, instance) { validateZhihuOptions(instance.options, instance.search_base_url ?? instance.base_url); },
  create(context) {
    const credential = requireCredential(context);
    const baseUrl = context.instance.search_base_url ?? context.instance.base_url;
    const provider = new ZhihuProvider({ ...commonOptions(context, credential, baseUrl), ...(credential.values === undefined ? {} : { apiKeys: credential.values }), options: context.instance.options as ZhihuOptions });
    return { query: {
      search: resultsProvider(provider),
      global: { name: provider.name, redactions: provider.redactions, async execute(request) { return { channel: 'results', value: { results: await provider.global(request) } }; } },
      synthesis: { name: provider.name, redactions: provider.redactions, async execute(request) { return typed(await provider.synthesize(request)); } },
    }, fetch: {} };
  },
};
const githubRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'github', adapter_version: '1', query_operations: [{ operation_id: 'repositories', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'none', endpoint: 'none' }, option_keys: [] },
  validate: (id, instance) => validateKnownOptions(id, instance, []),
  create(context) { const provider = new GitHubRepositoriesProvider({ ...(context.credential === undefined ? {} : { token: context.credential.value }), transport: context.transports.http, clock: context.clock }); return { query: { repositories: resultsProvider(provider) }, fetch: {} }; },
};
const duckduckgoRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'duckduckgo', adapter_version: '2', query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'none', endpoint: 'none' }, option_keys: [] },
  validate: (id, instance) => validateKnownOptions(id, instance, []),
  create(context) { return { query: { search: resultsProvider(new DuckDuckGoSearchProvider(context.transports.http)) }, fetch: {} }; },
};
const parallelRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'parallel',
    adapter_version: '2',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetch('extract')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: ['mode'],
  },
  validate(id, instance) {
    validateKnownOptions(id, instance, ['mode']);
    validateConfiguredBaseUrls(instance);
    validateParallelOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = context.instance.search_base_url ?? context.instance.base_url;
    const fetchBase = context.instance.fetch_base_url ?? context.instance.base_url;
    const mode = option(context.instance, 'mode') as 'turbo' | 'fast' | 'basic' | 'advanced' | undefined;
    const search = new ParallelSearchProvider({
      apiKey: credential.value,
      transport: context.transports.http,
      ...(searchBase === undefined || searchBase === PARALLEL_ORIGIN ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      ...(mode === undefined ? {} : { mode }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const extract = new ParallelExtractFetchProvider({
      apiKey: credential.value,
      transport: context.transports.http,
      ...(fetchBase === undefined || fetchBase === PARALLEL_ORIGIN ? {} : { baseUrl: fetchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'fetch'),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    return { query: { search: resultsProvider(search) }, fetch: { extract } };
  },
};
const searxngRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'searxng', adapter_version: '1', query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'none', endpoint: 'required' }, option_keys: [] },
  validate(id, instance) { validateKnownOptions(id, instance, []); const base = instance.search_base_url ?? instance.base_url; if (base !== undefined) validateSearxngBaseUrl(base); },
  create(context) { const baseUrl = context.instance.search_base_url ?? context.instance.base_url; if (baseUrl === undefined) throw incomplete(context.instance_id); const provider = new SearxngSearchProvider({ baseUrl, transport: context.transports.http, providerInstanceId: context.instance_id, clock: context.clock }); return { query: { search: resultsProvider(provider) }, fetch: {} }; },
};
const openAiCompatibleRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'openai-compatible', adapter_version: '1', query_operations: [{ operation_id: 'synthesis', output: { channel: 'typed', schema_id: 'nb-search.synthesis@1' }, built_in_async: true }], fetch_operations: [{ ...remoteFetch('fetch'), stages: [{ id: 'oac.reader', role: 'reader' }] }], activation: { credential: 'required', endpoint: 'required' }, option_keys: ['model', 'fallback_models'] },
  validate(id, instance) { validateKnownOptions(id, instance, ['model', 'fallback_models']); for (const url of [instance.base_url, instance.search_base_url, instance.fetch_base_url]) if (url !== undefined) validateOpenAiCompatibleBaseUrl(url); if (instance.options['model'] !== undefined) validateOpenAiCompatibleModel(instance.options['model']); validateOpenAiCompatibleFallbackModels(instance.options['fallback_models']); },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = context.instance.search_base_url ?? context.instance.base_url;
    const fetchBase = context.instance.fetch_base_url ?? context.instance.base_url;
    if (context.instance.options['model'] === undefined) return { query: {} as Readonly<Record<string, QueryProvider>>, fetch: {} as Readonly<Record<string, FetchProvider>> };
    const shared = { apiKey: credential.value, model: context.instance.options['model'] as string, fallbackModels: context.instance.options['fallback_models'] as readonly string[] | undefined, transport: context.transports.http, providerInstanceId: context.instance_id, credentialSlotId: credential.credential_slot_id, clock: context.clock };
    const query: Record<string, QueryProvider> = {};
    const fetch: Record<string, FetchProvider> = {};
    if (searchBase !== undefined) {
      const synthesis = new OpenAiCompatibleSynthesisProvider({ ...shared, baseUrl: searchBase });
      query['synthesis'] = { name: synthesis.name, redactions: synthesis.redactions, async execute(request) { return typed(await synthesis.synthesize(request)); } };
    }
    if (fetchBase !== undefined) {
      fetch['fetch'] = new OpenAiCompatibleFetchProvider({ ...shared, baseUrl: fetchBase });
    }
    return { query, fetch };
  },
};
const grokRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'grok', adapter_version: '2', query_operations: [{ operation_id: 'synthesis', output: { channel: 'typed', schema_id: 'nb-search.synthesis@1' }, built_in_async: true }, { operation_id: 'x-synthesis', output: { channel: 'typed', schema_id: 'nb-search.synthesis@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'required', endpoint: 'optional' }, option_keys: ['model', 'synthesis_model', 'x_synthesis_model'] },
  validate(id, instance) { validateKnownOptions(id, instance, ['model', 'synthesis_model', 'x_synthesis_model']); const base = instance.search_base_url ?? instance.base_url; if (base !== undefined) resolveGrokResponsesUrl(base); validateGrokModel(instance.options['model']); validateOptionalGrokModel(instance.options['synthesis_model']); validateOptionalGrokModel(instance.options['x_synthesis_model']); },
  create(context) { const credential = requireCredential(context); const baseUrl = context.instance.search_base_url ?? context.instance.base_url; const common = { apiKey: credential.value, transport: context.transports.http, ...(baseUrl === undefined ? {} : { baseUrl }), providerInstanceId: context.instance_id, credentialSlotId: credential.credential_slot_id, clock: context.clock }; const defaultModel = context.instance.options['model'] as string; const synthesis = new GrokResponsesProvider({ ...common, model: option(context.instance, 'synthesis_model') ?? defaultModel, tool: 'web_search' }); const xSynthesis = new GrokResponsesProvider({ ...common, model: option(context.instance, 'x_synthesis_model') ?? defaultModel, tool: 'x_search' }); return { query: { synthesis: grokSynthesisProvider(synthesis), 'x-synthesis': grokSynthesisProvider(xSynthesis) }, fetch: {} }; },
};
const grokResearchRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'grok-research',
    adapter_version: '1',
    query_operations: [
      { operation_id: 'research', output: { channel: 'typed', schema_id: 'nb-search.research@1' }, built_in_async: true, async_only: true },
      { operation_id: 'x-research', output: { channel: 'typed', schema_id: 'nb-search.research@1' }, built_in_async: true, async_only: true },
    ],
    fetch_operations: [],
    activation: { credential: 'required', endpoint: 'required' },
    option_keys: ['profile', 'max_turns', 'effort'],
  },
  validate(id, instance) {
    validateKnownOptions(id, instance, ['profile', 'max_turns', 'effort']);
    validateConfiguredBaseUrls(instance);
    if (instance.options['profile'] !== undefined) validateGrokResearchProfile(instance.options['profile']);
    if (instance.options['max_turns'] !== undefined) validateGrokResearchMaxTurns(instance.options['max_turns']);
    if (instance.options['effort'] !== undefined) validateGrokResearchEffort(instance.options['effort']);
  },
  create(context) {
    const credential = requireCredential(context);
    const baseUrl = context.instance.search_base_url ?? context.instance.base_url;
    if (baseUrl === undefined) throw incomplete(context.instance_id);
    const profile = context.instance.options['profile'] as GrokResearchProfile | undefined;
    const maxTurns = context.instance.options['max_turns'] as number | undefined;
    const effort = context.instance.options['effort'] as GrokResearchEffort | undefined;
    const shared = {
      apiKey: credential.value,
      transport: context.transports.http,
      baseUrl,
      ...(profile === undefined ? {} : { profile }),
      ...(maxTurns === undefined ? {} : { maxTurns }),
      ...(effort === undefined ? {} : { effort }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    };
    const research = new GrokResearchProvider({ ...shared, focus: 'general' });
    const xResearch = new GrokResearchProvider({ ...shared, focus: 'x' });
    return {
      query: {
        research: grokResearchOperationProvider(research),
        'x-research': grokResearchOperationProvider(xResearch),
      },
      fetch: {},
    };
  },
};
const gmaRegistration: ProviderRegistration = {
  descriptor: { provider_id: 'grok-multi-agent', adapter_version: '2', query_operations: [{ operation_id: 'research', output: { channel: 'typed', schema_id: 'nb-search.multi-agent-research@1' }, built_in_async: true }], fetch_operations: [], activation: { credential: 'required', endpoint: 'required' }, option_keys: ['model', 'reasoning_effort', 'api_mode'] },
  validate(id, instance) { validateKnownOptions(id, instance, ['model', 'reasoning_effort', 'api_mode']); const options = resolveGmaOptions(instance.options); const base = instance.search_base_url ?? instance.base_url; if (base !== undefined) resolveGmaUrl(base, options.api_mode); },
  create(context) { const credential = requireCredential(context); const baseUrl = context.instance.search_base_url ?? context.instance.base_url; if (baseUrl === undefined) throw incomplete(context.instance_id); const options = resolveGmaOptions(context.instance.options); const provider = new GrokMultiAgentProvider({ apiKey: credential.value, baseUrl, model: options.model, reasoningEffort: options.reasoning_effort, apiMode: options.api_mode, transport: context.transports.http, providerInstanceId: context.instance_id, credentialSlotId: credential.credential_slot_id, clock: context.clock }); return { query: { research: { name: 'grok-multi-agent', redactions: provider.redactions, async execute(request) { const value = await provider.research({ capability: 'multi-agent-research', query: request.query, brief: request.query, limit: request.limit, request_time_utc: request.request_time_utc, signal: request.signal }); return typed(value); } } }, fetch: {} }; },
};
function grokResearchOperationProvider(provider: GrokResearchProvider): QueryProvider { return { name: provider.name, redactions: provider.redactions, async execute(request) { const outcome = await provider.researchTask(request); return { channel: 'typed', status: outcome.status, data: toJson({ ...outcome.result, citation_status: citationStatus() }) }; }, cancelRemoteJob: async (jobId: string) => await provider.cancelRemoteJob(jobId) }; }
function resultsProvider(provider: import('./types.ts').SearchProvider): QueryProvider { return { name: provider.name, redactions: provider.redactions, async execute(request) { const returned = await provider.search({ query: request.query, limit: request.limit, ...(request.freshness === undefined ? {} : { freshness: request.freshness }), request_time_utc: request.request_time_utc, signal: request.signal }); const value = Array.isArray(returned) ? { results: returned } : returned; return { channel: 'results', value: value as import('./types.ts').QueryResultsValue }; } }; }
function grokSynthesisProvider(provider: GrokResponsesProvider): QueryProvider { return { name: provider.name, redactions: provider.redactions, async execute(request) { return typed(await provider.synthesize(request)); } }; }
function typed(value: unknown): QueryProviderValue { return { channel: 'typed', data: toJson(value) } }
function toJson(value: unknown): JsonValue { const encoded = JSON.stringify(value); if (encoded === undefined) throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Typed provider returned non-JSON output.'); try { return JSON.parse(encoded) as JsonValue; } catch (error) { throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Typed provider returned non-JSON output.', false, undefined, { cause: error }); } }
function commonOptions(context: ProviderFactoryContext, credential: SecretBinding, baseUrl = context.instance.base_url) { return { apiKey: credential.value, transport: context.transports.http, ...(baseUrl === undefined ? {} : { baseUrl }), providerInstanceId: context.instance_id, credentialSlotId: credential.credential_slot_id, clock: context.clock }; }
function validateConfiguredBaseUrls(instance: ProviderInstanceConfig): void {
  for (const candidate of [instance.base_url, instance.search_base_url, instance.fetch_base_url]) {
    if (candidate !== undefined) validateEndpointBaseUrl(candidate);
  }
}
function validateRelay(id: string, instance: ProviderInstanceConfig, keys: readonly string[]): void { validateKnownOptions(id, instance, keys); validateConfiguredBaseUrls(instance); if (instance.base_url !== undefined) validateProviderBaseUrl(instance.base_url); for (const key of keys) { const value = instance.options[key]; if (value !== undefined) { if (typeof value !== 'string') throw invalidOption(id); validateSearchPath(value); } } }
function validateKnownOptions(id: string, instance: ProviderInstanceConfig, keys: readonly string[]): void { if (Object.keys(instance.options).some((key) => !keys.includes(key))) throw invalidOption(id) }
function option(instance: ProviderInstanceConfig, key: string): string | undefined { return typeof instance.options[key] === 'string' ? instance.options[key] : undefined }
function validateOptionalGrokModel(value: unknown): void { if (value !== undefined) validateGrokModel(value) }
function invalidOption(id: string): NbSearchError { return new NbSearchError('CONFIGURATION_ERROR', `Provider instance ${id} has invalid options.`) }
function incomplete(id: string): NbSearchError { return new NbSearchError('LANE_NOT_CONFIGURED', `Provider instance ${id} is incomplete.`) }
function requireCredential(context: ProviderFactoryContext): SecretBinding { if (context.credential === undefined || context.credential.credential_slot_id !== context.instance.credential_slot_id) throw incomplete(context.instance_id); return context.credential }
function citationStatus(): { claim_linked_citations: false; evidence_map_available: false; semantic_verification: false } { return { claim_linked_citations: false, evidence_map_available: false, semantic_verification: false } }
