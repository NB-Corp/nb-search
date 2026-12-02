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

export const DEFAULT_YOU_BASE_URL = 'https://ydc-index.io';
const FORBIDDEN_YOU_HOST = 'api.you.com';

export interface YouProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export function validateYouBaseUrl(raw: string): URL {
  const parsed = validateEndpointBaseUrl(raw, 'You.com base URL');
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/u, '');
  if (normalizedHost === FORBIDDEN_YOU_HOST) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'You.com Search/Extract must use https://ydc-index.io (or a custom relay), never https://api.you.com.');
  }
  return parsed;
}

export class YouSearchProvider implements SearchProvider {
  readonly name = 'you' as const;
  readonly provider_id = 'you' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: YouProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'you.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_YOU_BASE_URL;
    validateYouBaseUrl(base);
    this.endpoint = resolveEndpointPath(base, '/v1/search');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const freshness = mapFreshness(request.freshness);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          query: request.query,
          count: Math.min(Math.max(1, request.limit), 100),
          ...(freshness === undefined ? {} : { freshness }),
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !isRecord(response.body['results'])) {
        throw malformedSearchResponse(this.name);
      }
      const webRows = response.body['results']['web'];
      const newsRows = response.body['results']['news'];
      if (!Array.isArray(webRows) && !Array.isArray(newsRows)) {
        throw malformedSearchResponse(this.name);
      }
      const merged = [
        ...(Array.isArray(webRows) ? webRows : []),
        ...(Array.isArray(newsRows) ? newsRows : []),
      ];
      const seen = new Set<string>();
      const results: ProviderResult[] = [];
      for (const item of merged.slice(0, 200)) {
        if (!isRecord(item)) continue;
        const rawUrl = stringValue(item['url']).trim();
        const canonical = rawUrl === '' ? undefined : normalizeUrl(rawUrl);
        if (canonical === undefined || seen.has(canonical)) continue;
        seen.add(canonical);
        const snippet = normalizedText(item['description']) || joinSnippets(item['snippets']);
        const publishedAt = normalizedText(item['page_age'] ?? item['published_at']);
        results.push({
          title: normalizedText(item['title']),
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

export class YouExtractFetchProvider implements FetchProvider {
  readonly name = 'you' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: YouProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_YOU_BASE_URL;
    validateYouBaseUrl(base);
    this.endpoint = resolveEndpointPath(base, '/v1/extract');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The You.com extract pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          url: sourceUrl,
          full_page: { extraction_formats: ['markdown'] },
          extraction_source: 'blend',
        },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedFetchResponse(this.name);
      const contents = isRecord(response.body['contents']) ? response.body['contents'] : undefined;
      const fullPage = isRecord(contents?.['full_page']) ? contents['full_page'] : undefined;
      const rawMarkdown = typeof fullPage?.['markdown'] === 'string' ? fullPage['markdown'] : undefined;
      if (rawMarkdown === undefined) throw malformedFetchResponse(this.name);
      const content = request.representation === 'text' ? markdownToPlainText(rawMarkdown) : rawMarkdown;
      const finalUrl = stringValue(response.body['url']) || sourceUrl;
      const title = normalizedText(response.body['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, finalUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const youRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'you',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetchOperation('extract')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, []);
    validateConfiguredBaseUrls(instance);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_YOU_BASE_URL);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_YOU_BASE_URL);
    const search = new YouSearchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const extract = new YouExtractFetchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.fetch_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: fetchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'fetch'),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    return { query: { search: asResultsProvider(search) }, fetch: { extract } };
  },
};

function mapFreshness(freshness: Freshness | undefined): 'day' | 'week' | 'month' | 'year' | undefined {
  switch (freshness) {
    case 'pd': return 'day';
    case 'pw': return 'week';
    case 'pm': return 'month';
    case 'py': return 'year';
    default: return undefined;
  }
}

function joinSnippets(value: unknown): string {
  return Array.isArray(value) ? value.map(normalizedText).filter(Boolean).join(' … ') : '';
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

function collectRedactions(
  auth: ReturnType<typeof buildAuthHeaders>,
  apiKeys: readonly string[] | undefined,
  authMode: ProviderAuthMode | undefined,
  baseUrl: string | undefined,
  endpoint: string,
): string[] {
  const set = new Set<string>(auth.redactions);
  for (const key of apiKeys ?? []) {
    for (const entry of buildAuthHeaders(key, { kind: 'header', name: 'X-API-Key' }, authMode).redactions) {
      set.add(entry);
    }
  }
  if (baseUrl !== undefined) {
    set.add(baseUrl);
    set.add(endpoint);
  }
  return [...set];
}

function validateConfiguredBaseUrls(instance: ProviderInstanceConfig): void {
  for (const candidate of [instance.base_url, instance.search_base_url, instance.fetch_base_url]) {
    if (candidate !== undefined) validateYouBaseUrl(candidate);
  }
}

function requireCredential(context: ProviderFactoryContext): SecretBinding {
  if (context.credential === undefined || context.credential.credential_slot_id !== context.instance.credential_slot_id) {
    throw new NbSearchError('LANE_NOT_CONFIGURED', `Provider instance ${context.instance_id} is incomplete.`);
  }
  return context.credential;
}
