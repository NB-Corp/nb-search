import type { ProviderAuthMode, ProviderInstanceConfig } from '../config-schema.ts';
import type { SecretBinding } from '../config-sources.ts';
import { NbSearchError } from '../errors.ts';
import type { ProviderFactoryContext, ProviderRegistration } from '../provider-registry.ts';
import type { HttpTransport } from '../transport.ts';
import type {
  CredentialSlotId,
  FetchOperationDescriptor,
  FetchProvider,
  FetchProviderRequest,
  FetchProviderResult,
  Freshness,
  ProviderInstanceId,
  ProviderResult,
  ProviderSearchRequest,
  QueryProvider,
  QueryResultsValue,
  SearchProvider,
} from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  SEARCH_RESPONSE_MAX_BYTES,
  assertFetchStatus,
  assertSearchStatus,
  buildAuthHeaders,
  isRecord,
  malformedFetchResponse,
  malformedSearchResponse,
  markdownToPlainText,
  normalizedText,
  resolveEndpointPath,
  resolveOperationAuthMode,
  resolveOperationBaseUrl,
  stringValue,
  truncateFetchContent,
  validateEndpointBaseUrl,
  wrapFetchProviderError,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_LINKUP_BASE_URL = 'https://api.linkup.so';
const LINKUP_DEPTHS = new Set(['flash', 'fast', 'standard', 'deep']);
const LINKUP_FETCH_MODES = new Set(['standard', 'pro']);
const LINKUP_OPTION_KEYS = ['depth', 'mode'] as const;

export type LinkupSearchDepth = 'flash' | 'fast' | 'standard' | 'deep';
export type LinkupFetchMode = 'standard' | 'pro';

export interface LinkupSearchProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  depth?: LinkupSearchDepth;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export interface LinkupFetchProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  mode?: LinkupFetchMode;
  clock?: () => Date;
}

export function validateLinkupOptions(options: Readonly<Record<string, unknown>>): void {
  const depth = options['depth'];
  if (depth !== undefined && (typeof depth !== 'string' || !LINKUP_DEPTHS.has(depth))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Linkup option depth must be one of flash, fast, standard, or deep.');
  }
  const mode = options['mode'];
  if (mode !== undefined && (typeof mode !== 'string' || !LINKUP_FETCH_MODES.has(mode))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Linkup option mode must be either standard or pro.');
  }
}

export class LinkupSearchProvider implements SearchProvider {
  readonly name = 'linkup' as const;
  readonly provider_id = 'linkup' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly depth: LinkupSearchDepth;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: LinkupSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'linkup.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_LINKUP_BASE_URL;
    validateEndpointBaseUrl(base, 'Linkup base URL');
    this.endpoint = resolveEndpointPath(base, '/v1/search');
    this.depth = options.depth ?? 'standard';
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const fromDate = freshnessStartDate(request.freshness, request.request_time_utc, this.options.clock);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          q: request.query,
          depth: this.depth,
          outputType: 'searchResults',
          maxResults: Math.min(Math.max(1, request.limit), 20),
          ...(fromDate === undefined ? {} : { fromDate }),
          includeImages: false,
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['results'])) {
        throw malformedSearchResponse(this.name);
      }
      const results: ProviderResult[] = [];
      for (const item of response.body['results'].slice(0, 100)) {
        if (!isRecord(item)) continue;
        const rawUrl = stringValue(item['url']).trim();
        if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
        const snippet = normalizedText(item['content']);
        const publishedAt = normalizedText(item['publishedAt']);
        results.push({
          title: normalizedText(item['name']) || normalizedText(item['title']),
          url: rawUrl,
          ...(snippet === '' ? {} : { snippet }),
          ...(publishedAt === '' ? {} : { published_at: publishedAt }),
        });
        if (results.length >= request.limit) break;
      }
      return results;
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export class LinkupFetchProvider implements FetchProvider {
  readonly name = 'linkup' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly mode: LinkupFetchMode;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: LinkupFetchProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_LINKUP_BASE_URL;
    validateEndpointBaseUrl(base, 'Linkup base URL');
    this.endpoint = resolveEndpointPath(base, '/v1/fetch');
    this.mode = options.mode ?? 'standard';
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Linkup fetch pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          url: sourceUrl,
          mode: this.mode,
          renderJs: false,
          includeRawContent: false,
        },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || typeof response.body['markdown'] !== 'string') {
        throw malformedFetchResponse(this.name);
      }
      const rawMarkdown = response.body['markdown'];
      const content = request.representation === 'text' ? markdownToPlainText(rawMarkdown) : rawMarkdown;
      const title = normalizedText(response.body['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, sourceUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const linkupRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'linkup',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetchOperation('fetch')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [...LINKUP_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, LINKUP_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validateLinkupOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_LINKUP_BASE_URL);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_LINKUP_BASE_URL);
    const depth = context.instance.options['depth'] as LinkupSearchDepth | undefined;
    const mode = context.instance.options['mode'] as LinkupFetchMode | undefined;
    const search = new LinkupSearchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      ...(depth === undefined ? {} : { depth }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const fetch = new LinkupFetchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.fetch_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: fetchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'fetch'),
      ...(mode === undefined ? {} : { mode }),
      clock: context.clock,
    });
    return { query: { search: asResultsProvider(search) }, fetch: { fetch } };
  },
};

function collectRedactions(
  auth: ReturnType<typeof buildAuthHeaders>,
  apiKeys: readonly string[] | undefined,
  authMode: ProviderAuthMode | undefined,
  baseUrl: string | undefined,
  endpoint: string,
): string[] {
  const set = new Set<string>(auth.redactions);
  for (const key of apiKeys ?? []) {
    for (const entry of buildAuthHeaders(key, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, authMode).redactions) {
      set.add(entry);
    }
  }
  if (baseUrl !== undefined) {
    set.add(baseUrl);
    set.add(endpoint);
  }
  return [...set];
}

function freshnessStartDate(
  freshness: Freshness | undefined,
  requestTimeUtc: string | undefined,
  clock?: () => Date,
): string | undefined {
  const days = freshness === 'pd' ? 1 : freshness === 'pw' ? 7 : freshness === 'pm' ? 30 : freshness === 'py' ? 365 : undefined;
  if (days === undefined) return undefined;
  const parsed = requestTimeUtc === undefined ? Number.NaN : Date.parse(requestTimeUtc);
  const baseMs = Number.isFinite(parsed) ? parsed : (clock?.() ?? new Date()).getTime();
  return new Date(baseMs - days * 86_400_000).toISOString().slice(0, 10);
}

function remoteFetchOperation(operation_id: string): FetchOperationDescriptor {
  return {
    operation_id,
    schema_id: 'nb-search.fetch@1',
    input_kinds: ['url'],
    media_types: ['text/html', 'text/plain', 'text/markdown'],
    representations: ['markdown', 'text'],
    execution_modes: ['sync'],
    egress: 'url',
    stages: [{ id: 'remote.acquire', role: 'acquire' }, { id: 'content.extract', role: 'extract' }],
  };
}

function asResultsProvider(provider: SearchProvider): QueryProvider {
  return {
    name: provider.name,
    redactions: provider.redactions,
    async execute(request) {
      const returned = await provider.search({
        query: request.query,
        limit: request.limit,
        ...(request.freshness === undefined ? {} : { freshness: request.freshness }),
        request_time_utc: request.request_time_utc,
        signal: request.signal,
      });
      const value = Array.isArray(returned) ? { results: returned } : returned;
      return { channel: 'results', value: value as QueryResultsValue };
    },
  };
}

function validateKnownOptions(instanceId: string, instance: ProviderInstanceConfig, allowed: readonly string[]): void {
  if (Object.keys(instance.options).some((key) => !allowed.includes(key))) {
    throw new NbSearchError('CONFIGURATION_ERROR', `Provider instance ${instanceId} has invalid options.`);
  }
}

function validateConfiguredBaseUrls(instance: ProviderInstanceConfig): void {
  for (const candidate of [instance.base_url, instance.search_base_url, instance.fetch_base_url]) {
    if (candidate !== undefined) validateEndpointBaseUrl(candidate);
  }
}

function requireCredential(context: ProviderFactoryContext): SecretBinding {
  if (context.credential === undefined || context.credential.credential_slot_id !== context.instance.credential_slot_id) {
    throw new NbSearchError('LANE_NOT_CONFIGURED', `Provider instance ${context.instance_id} is incomplete.`);
  }
  return context.credential;
}
