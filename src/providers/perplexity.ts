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
  fetchHttpError,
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

export const DEFAULT_PERPLEXITY_BASE_URL = 'https://api.perplexity.ai';
const PERPLEXITY_MAX_QUERY_BYTES = 8192;
const PERPLEXITY_SEARCH_TYPES = new Set(['web', 'fast', 'people']);
const PERPLEXITY_OPTION_KEYS = ['search_type'] as const;

export type PerplexitySearchType = 'web' | 'fast' | 'people';

export interface PerplexityProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  searchType?: PerplexitySearchType;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export function validatePerplexityOptions(options: Readonly<Record<string, unknown>>): void {
  const searchType = options['search_type'];
  if (searchType !== undefined && (typeof searchType !== 'string' || !PERPLEXITY_SEARCH_TYPES.has(searchType))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Perplexity option search_type must be one of web, fast, or people.');
  }
}

export class PerplexitySearchProvider implements SearchProvider {
  readonly name = 'perplexity' as const;
  readonly provider_id = 'perplexity' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly searchType: PerplexitySearchType;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: PerplexityProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'perplexity.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_PERPLEXITY_BASE_URL;
    validateEndpointBaseUrl(base, 'Perplexity base URL');
    this.endpoint = resolveEndpointPath(base, '/search');
    this.searchType = options.searchType ?? 'web';
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const byteLength = Buffer.byteLength(request.query, 'utf8');
      if (byteLength > PERPLEXITY_MAX_QUERY_BYTES) {
        throw new NbSearchError('INVALID_INPUT', 'Perplexity search query exceeds the 8192-byte UTF-8 limit.', false, this.name, {
          data: { characters: byteLength, max_characters: PERPLEXITY_MAX_QUERY_BYTES, reason: 'query_utf8_bytes_exceeded' },
        });
      }
      const maxCap = this.searchType === 'people' ? 50 : 20;
      const recency = mapRecency(request.freshness);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          query: request.query,
          max_results: Math.min(Math.max(1, request.limit), maxCap),
          search_type: this.searchType,
          ...(recency === undefined ? {} : { search_recency_filter: recency }),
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
        const snippet = normalizedText(item['snippet']);
        const publishedAt = normalizedText(item['date'] ?? item['last_updated']);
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

export class PerplexityContextFetchProvider implements FetchProvider {
  readonly name = 'perplexity' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: Omit<PerplexityProviderOptions, 'searchType'>) {
    const base = options.baseUrl ?? DEFAULT_PERPLEXITY_BASE_URL;
    validateEndpointBaseUrl(base, 'Perplexity base URL');
    this.endpoint = resolveEndpointPath(base, '/v1/context');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Perplexity context pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: { urls: [sourceUrl], formats: ['markdown'] },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      if (response.status === 401 && isInsufficientQuotaError(response.body)) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'perplexity quota is exhausted (HTTP 401).', false, this.name, {
          data: { status: 401, reason: 'insufficient_quota' },
        });
      }
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['results'])) {
        throw malformedFetchResponse(this.name);
      }
      const item = findByUrl(response.body['results'], sourceUrl);
      if (item === undefined) throw malformedFetchResponse(this.name);

      const statusObj = isRecord(item['status']) ? item['status'] : undefined;
      const statusType = stringValue(statusObj?.['type']);
      if (statusType !== 'ok') {
        const statusCode = statusObj?.['status_code'];
        if (typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599) {
          throw fetchHttpError(statusCode, this.name);
        }
        throw new NbSearchError('PROVIDER_UNAVAILABLE', `perplexity context returned non-ok status "${statusType || 'unknown'}".`, false, this.name, {
          data: { task_status: statusType || 'unknown' },
        });
      }

      const rawMarkdown = typeof item['markdown'] === 'string' ? item['markdown'] : undefined;
      if (rawMarkdown === undefined) throw malformedFetchResponse(this.name);
      const content = request.representation === 'text' ? markdownToPlainText(rawMarkdown) : rawMarkdown;
      const metadata = isRecord(item['metadata']) ? item['metadata'] : undefined;
      const title = normalizedText(metadata?.['title'] ?? item['title']);
      const finalUrl = stringValue(metadata?.['source_url']) || stringValue(item['url']) || sourceUrl;
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, finalUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const perplexityRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'perplexity',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetchOperation('context')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [...PERPLEXITY_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, PERPLEXITY_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validatePerplexityOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_PERPLEXITY_BASE_URL);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_PERPLEXITY_BASE_URL);
    const searchType = context.instance.options['search_type'] as PerplexitySearchType | undefined;
    const search = new PerplexitySearchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      ...(searchType === undefined ? {} : { searchType }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const fetch = new PerplexityContextFetchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.fetch_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: fetchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'fetch'),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    return { query: { search: asResultsProvider(search) }, fetch: { context: fetch } };
  },
};

function isInsufficientQuotaError(body: unknown): boolean {
  if (!isRecord(body) || !isRecord(body['error'])) return false;
  return body['error']['type'] === 'insufficient_quota' || body['error']['code'] === 'insufficient_quota';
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

function mapRecency(freshness: Freshness | undefined): 'day' | 'week' | 'month' | 'year' | undefined {
  switch (freshness) {
    case 'pd': return 'day';
    case 'pw': return 'week';
    case 'pm': return 'month';
    case 'py': return 'year';
    default: return undefined;
  }
}

function findByUrl(items: readonly unknown[], sourceUrl: string): Record<string, unknown> | undefined {
  const target = normalizeUrl(sourceUrl);
  const records = items.filter(isRecord);
  return records.find((item) => {
    const candidate = stringValue(item['url']);
    return candidate === sourceUrl || (target !== undefined && normalizeUrl(candidate) === target);
  }) ?? records[0];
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
