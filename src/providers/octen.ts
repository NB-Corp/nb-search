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

export const DEFAULT_OCTEN_BASE_URL = 'https://api.octen.ai';
const OCTEN_MAX_QUERY_CHARS = 500;
const OCTEN_RESULT_TYPES = new Set(['dynamic', 'standard']);
const OCTEN_OPTION_KEYS = ['result_type', 'full_content'] as const;

export type OctenResultType = 'dynamic' | 'standard';

export interface OctenProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  resultType?: OctenResultType;
  fullContent?: boolean;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export function validateOctenOptions(options: Readonly<Record<string, unknown>>): void {
  const resultType = options['result_type'];
  if (resultType !== undefined && (typeof resultType !== 'string' || !OCTEN_RESULT_TYPES.has(resultType))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Octen option result_type must be either dynamic or standard.');
  }
  const fullContent = options['full_content'];
  if (fullContent !== undefined && typeof fullContent !== 'boolean') {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Octen option full_content must be a boolean.');
  }
}

export class OctenSearchProvider implements SearchProvider {
  readonly name = 'octen' as const;
  readonly provider_id = 'octen' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly resultType: OctenResultType;
  private readonly fullContent: boolean;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: OctenProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'octen.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_OCTEN_BASE_URL;
    validateEndpointBaseUrl(base, 'Octen base URL');
    this.endpoint = resolveEndpointPath(base, '/search');
    this.resultType = options.resultType ?? 'dynamic';
    this.fullContent = options.fullContent ?? false;
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const characters = [...request.query].length;
      if (characters > OCTEN_MAX_QUERY_CHARS) {
        throw new NbSearchError('INVALID_INPUT', 'Octen search query exceeds the 500-character limit.', false, this.name, {
          data: { characters, max_characters: OCTEN_MAX_QUERY_CHARS },
        });
      }
      const timeRange = mapTimeRange(request.freshness);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          query: request.query,
          count: Math.min(Math.max(1, request.limit), 100),
          result_type: this.resultType,
          format: 'markdown',
          highlight: { enable: true },
          full_content: { enable: this.fullContent },
          ...(timeRange === undefined ? {} : { time_range: timeRange }),
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedSearchResponse(this.name);
      const code = response.body['code'];
      if (code !== 0) {
        if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) {
          assertSearchStatus(code, this.name, response.headers, this.options.clock, response.body);
        }
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'octen returned a non-zero business status code.', false, this.name, {
          data: { code: String(code ?? 'unknown') },
        });
      }
      const data = isRecord(response.body['data']) ? response.body['data'] : undefined;
      if (data === undefined || !Array.isArray(data['results'])) {
        throw malformedSearchResponse(this.name);
      }
      const results: ProviderResult[] = [];
      for (const item of data['results'].slice(0, 100)) {
        if (!isRecord(item)) continue;
        const rawUrl = stringValue(item['url']).trim();
        if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
        const snippet = this.fullContent
          ? (normalizedText(item['full_content']) || normalizedText(item['highlight']) || normalizedText(item['snippet']))
          : (normalizedText(item['highlight']) || normalizedText(item['full_content']) || normalizedText(item['snippet']));
        const publishedAt = normalizedText(item['time_published'] ?? item['time_last_crawled']);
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

export class OctenExtractFetchProvider implements FetchProvider {
  readonly name = 'octen' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: Omit<OctenProviderOptions, 'resultType' | 'fullContent'>) {
    const base = options.baseUrl ?? DEFAULT_OCTEN_BASE_URL;
    validateEndpointBaseUrl(base, 'Octen base URL');
    this.endpoint = resolveEndpointPath(base, '/extract');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Octen extract pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: { urls: [sourceUrl], mode: 'auto', format: request.representation },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedFetchResponse(this.name);
      const code = response.body['code'];
      if (code !== 0) {
        if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) {
          assertFetchStatus(code, this.name, response.headers, this.options.clock, response.body);
        }
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'octen extract returned a non-zero business status code.', false, this.name, {
          data: { code: String(code ?? 'unknown') },
        });
      }
      const data = isRecord(response.body['data']) ? response.body['data'] : undefined;
      if (data === undefined || !Array.isArray(data['results'])) {
        throw malformedFetchResponse(this.name);
      }
      const item = findByUrl(data['results'], sourceUrl);
      if (item === undefined) throw malformedFetchResponse(this.name);
      if (item['status'] !== 'success') {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', `octen extract returned status "${stringValue(item['status']) || 'failed'}".`, false, this.name, {
          data: { task_status: stringValue(item['status']) || 'failed' },
        });
      }
      const fullContent = typeof item['full_content'] === 'string' ? item['full_content'] : undefined;
      const highlights = typeof item['highlights'] === 'string'
        ? item['highlights']
        : Array.isArray(item['highlights'])
          ? item['highlights'].filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').join('\n\n')
          : undefined;
      const rawContent = fullContent ?? (highlights !== undefined && highlights !== '' ? highlights : undefined);
      if (rawContent === undefined) throw malformedFetchResponse(this.name);
      const finalUrl = stringValue(item['url']) || sourceUrl;
      const title = normalizedText(item['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, finalUrl, rawContent, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const octenRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'octen',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetchOperation('extract')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [...OCTEN_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, OCTEN_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validateOctenOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_OCTEN_BASE_URL);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_OCTEN_BASE_URL);
    const resultType = context.instance.options['result_type'] as OctenResultType | undefined;
    const fullContent = context.instance.options['full_content'] as boolean | undefined;
    const search = new OctenSearchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      ...(resultType === undefined ? {} : { resultType }),
      ...(fullContent === undefined ? {} : { fullContent }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const extract = new OctenExtractFetchProvider({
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

function mapTimeRange(freshness: Freshness | undefined): 'day' | 'week' | 'month' | 'year' | undefined {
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
