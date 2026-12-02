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

export const DEFAULT_VALYU_BASE_URL = 'https://api.valyu.ai';
const VALYU_SEARCH_TYPES = new Set(['all', 'web', 'proprietary', 'news']);
const VALYU_EXTRACT_EFFORTS = new Set(['auto', 'normal', 'high']);
const VALYU_OPTION_KEYS = ['search_type', 'fast_mode', 'extract_effort'] as const;

export type ValyuSearchType = 'all' | 'web' | 'proprietary' | 'news';
export type ValyuExtractEffort = 'auto' | 'normal' | 'high';

export interface ValyuSearchProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  searchType?: ValyuSearchType;
  fastMode?: boolean;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export interface ValyuContentsProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  extractEffort?: ValyuExtractEffort;
  clock?: () => Date;
}

export function validateValyuOptions(options: Readonly<Record<string, unknown>>): void {
  const searchType = options['search_type'];
  if (searchType !== undefined && (typeof searchType !== 'string' || !VALYU_SEARCH_TYPES.has(searchType))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Valyu option search_type must be one of all, web, proprietary, or news.');
  }
  const fastMode = options['fast_mode'];
  if (fastMode !== undefined && typeof fastMode !== 'boolean') {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Valyu option fast_mode must be a boolean.');
  }
  const extractEffort = options['extract_effort'];
  if (extractEffort !== undefined && (typeof extractEffort !== 'string' || !VALYU_EXTRACT_EFFORTS.has(extractEffort))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Valyu option extract_effort must be one of auto, normal, or high.');
  }
}

export class ValyuSearchProvider implements SearchProvider {
  readonly name = 'valyu' as const;
  readonly provider_id = 'valyu' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly searchType: ValyuSearchType;
  private readonly fastMode: boolean;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: ValyuSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'valyu.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_VALYU_BASE_URL;
    validateEndpointBaseUrl(base, 'Valyu base URL');
    this.endpoint = resolveEndpointPath(base, '/v1/search');
    this.searchType = options.searchType ?? 'all';
    this.fastMode = options.fastMode ?? true;
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const startDate = freshnessStartDate(request.freshness, request.request_time_utc, this.options.clock);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          query: request.query,
          max_num_results: Math.min(Math.max(1, request.limit), 20),
          search_type: this.searchType,
          fast_mode: this.fastMode,
          ...(startDate === undefined ? {} : { start_date: startDate }),
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedSearchResponse(this.name);
      if (response.body['success'] === false) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'valyu search returned success=false.', false, this.name);
      }
      if (!Array.isArray(response.body['results'])) throw malformedSearchResponse(this.name);

      const results: ProviderResult[] = [];
      for (const item of response.body['results'].slice(0, 100)) {
        if (!isRecord(item)) continue;
        const rawUrl = stringValue(item['url']).trim();
        if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
        const snippet = normalizedText(item['description']) || normalizedText(item['content']);
        const publishedAt = normalizedText(item['publication_date']);
        const siteName = normalizedText(item['source']);
        results.push({
          title: normalizedText(item['title']),
          url: rawUrl,
          ...(snippet === '' ? {} : { snippet }),
          ...(publishedAt === '' ? {} : { published_at: publishedAt }),
          ...(siteName === '' ? {} : { site_name: siteName }),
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

export class ValyuContentsFetchProvider implements FetchProvider {
  readonly name = 'valyu' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly extractEffort: ValyuExtractEffort;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: ValyuContentsProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_VALYU_BASE_URL;
    validateEndpointBaseUrl(base, 'Valyu base URL');
    this.endpoint = resolveEndpointPath(base, '/v1/contents');
    this.extractEffort = options.extractEffort ?? 'auto';
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Valyu contents pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: { urls: [sourceUrl], extract_effort: this.extractEffort },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      if (response.status === 202) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'valyu contents returned HTTP 202 async receipt, which is not supported for sync fetch.', false, this.name, {
          data: { status: 202, reason: 'async_receipt_unsupported' },
        });
      }
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedFetchResponse(this.name);
      const rows = Array.isArray(response.body['results']) ? response.body['results'] : undefined;
      const item = rows === undefined ? undefined : findByUrl(rows, sourceUrl);
      if (item === undefined) {
        if (response.body['success'] === false) {
          throw new NbSearchError('PROVIDER_UNAVAILABLE', 'valyu contents returned success=false.', false, this.name);
        }
        throw malformedFetchResponse(this.name);
      }
      const httpStatus = item['http_status'];
      if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && (httpStatus === 401 || httpStatus === 404 || httpStatus === 410)) {
        throw fetchHttpError(httpStatus, this.name);
      }
      const status = stringValue(item['status']);
      if (status !== 'success') {
        if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) {
          throw fetchHttpError(httpStatus, this.name);
        }
        throw new NbSearchError('PROVIDER_UNAVAILABLE', `valyu contents returned status "${status || 'failed'}".`, false, this.name, {
          data: { task_status: status || 'failed' },
        });
      }
      if (response.body['success'] === false) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'valyu contents returned success=false.', false, this.name);
      }
      const rawContent = typeof item['content'] === 'string' ? item['content'] : undefined;
      if (rawContent === undefined) throw malformedFetchResponse(this.name);
      const content = request.representation === 'text' ? markdownToPlainText(rawContent) : rawContent;
      const finalUrl = stringValue(item['final_url']) || stringValue(item['url']) || sourceUrl;
      const title = normalizedText(item['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, finalUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const valyuRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'valyu',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetchOperation('contents')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [...VALYU_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, VALYU_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validateValyuOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_VALYU_BASE_URL);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_VALYU_BASE_URL);
    const searchType = context.instance.options['search_type'] as ValyuSearchType | undefined;
    const fastMode = context.instance.options['fast_mode'] as boolean | undefined;
    const extractEffort = context.instance.options['extract_effort'] as ValyuExtractEffort | undefined;
    const search = new ValyuSearchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      ...(searchType === undefined ? {} : { searchType }),
      ...(fastMode === undefined ? {} : { fastMode }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const contents = new ValyuContentsFetchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.fetch_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: fetchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'fetch'),
      ...(extractEffort === undefined ? {} : { extractEffort }),
      clock: context.clock,
    });
    return { query: { search: asResultsProvider(search) }, fetch: { contents } };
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
