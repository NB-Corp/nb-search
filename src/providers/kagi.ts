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

export const DEFAULT_KAGI_BASE_URL = 'https://kagi.com/api/v1';
export const DEFAULT_KAGI_V0_BASE_URL = 'https://kagi.com/api/v0';
const KAGI_API_VERSIONS = new Set(['v1', 'v0']);
const KAGI_OPTION_KEYS = ['api_version'] as const;

export type KagiApiVersion = 'v1' | 'v0';

export interface KagiSearchProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  apiVersion?: KagiApiVersion;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export interface KagiExtractProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  clock?: () => Date;
}

export function validateKagiOptions(options: Readonly<Record<string, unknown>>): void {
  const version = options['api_version'];
  if (version !== undefined && (typeof version !== 'string' || !KAGI_API_VERSIONS.has(version))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Kagi option api_version must be either v1 or v0.');
  }
}

export class KagiSearchProvider implements SearchProvider {
  readonly name = 'kagi' as const;
  readonly provider_id = 'kagi' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly apiVersion: KagiApiVersion;
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: KagiSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'kagi.default';
    this.credential_slot_id = options.credentialSlotId;
    this.apiVersion = options.apiVersion ?? 'v1';
    const defaultBase = this.apiVersion === 'v0' ? DEFAULT_KAGI_V0_BASE_URL : DEFAULT_KAGI_BASE_URL;
    const base = options.baseUrl ?? defaultBase;
    validateEndpointBaseUrl(base, 'Kagi base URL');
    this.endpoint = resolveEndpointPath(base, '/search');
    const nativeAuth = this.apiVersion === 'v0'
      ? { kind: 'header' as const, name: 'Authorization', prefix: 'Bot ' }
      : { kind: 'header' as const, name: 'Authorization', prefix: 'Bearer ' };
    this.auth = buildAuthHeaders(options.apiKey, nativeAuth, options.authMode);
    this.redactions = collectRedactions(this.auth, nativeAuth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      if (this.apiVersion === 'v0') {
        return await this.searchV0(request);
      }
      return await this.searchV1(request);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }

  private async searchV1(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    const afterDate = freshnessAfterDate(request.freshness, request.request_time_utc, this.options.clock);
    const response = await this.options.transport.send<unknown>({
      url: this.endpoint,
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
      body: {
        query: request.query,
        workflow: 'search',
        format: 'json',
        limit: Math.min(Math.max(1, request.limit), 100),
        ...(afterDate === undefined ? {} : { filters: { after: afterDate } }),
      },
      response_type: 'json',
      max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
      redirect: 'manual',
      auth_injection: this.auth.auth_injection,
      signal: request.signal,
    });
    assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
    if (!isRecord(response.body) || !isRecord(response.body['data']) || !Array.isArray(response.body['data']['search'])) {
      throw malformedSearchResponse(this.name);
    }
    const results: ProviderResult[] = [];
    for (const item of response.body['data']['search'].slice(0, 100)) {
      if (!isRecord(item)) continue;
      const rawUrl = stringValue(item['url']).trim();
      if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
      const snippet = normalizedText(item['snippet']);
      const publishedAt = normalizedText(item['time'] ?? item['published']);
      results.push({
        title: normalizedText(item['title']),
        url: rawUrl,
        ...(snippet === '' ? {} : { snippet }),
        ...(publishedAt === '' ? {} : { published_at: publishedAt }),
      });
      if (results.length >= request.limit) break;
    }
    return results;
  }

  private async searchV0(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    const url = new URL(this.endpoint);
    url.searchParams.set('q', request.query);
    url.searchParams.set('limit', String(Math.min(Math.max(1, request.limit), 100)));
    const response = await this.options.transport.send<unknown>({
      url: url.toString(),
      method: 'GET',
      headers: { Accept: 'application/json', ...this.auth.headers },
      response_type: 'json',
      max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
      redirect: 'manual',
      auth_injection: this.auth.auth_injection,
      signal: request.signal,
    });
    assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
    if (!isRecord(response.body) || !Array.isArray(response.body['data'])) {
      throw malformedSearchResponse(this.name);
    }
    const results: ProviderResult[] = [];
    for (const item of response.body['data'].slice(0, 100)) {
      if (!isRecord(item) || item['t'] !== 0) continue;
      const rawUrl = stringValue(item['url']).trim();
      if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
      const snippet = normalizedText(item['snippet']);
      const publishedAt = normalizedText(item['published']);
      results.push({
        title: normalizedText(item['title']),
        url: rawUrl,
        ...(snippet === '' ? {} : { snippet }),
        ...(publishedAt === '' ? {} : { published_at: publishedAt }),
      });
      if (results.length >= request.limit) break;
    }
    return results;
  }
}

export class KagiExtractFetchProvider implements FetchProvider {
  readonly name = 'kagi' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: KagiExtractProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_KAGI_BASE_URL;
    validateEndpointBaseUrl(base, 'Kagi base URL');
    this.endpoint = resolveEndpointPath(base, '/extract');
    const nativeAuth = { kind: 'header' as const, name: 'Authorization', prefix: 'Bearer ' };
    this.auth = buildAuthHeaders(options.apiKey, nativeAuth, options.authMode);
    this.redactions = collectRedactions(this.auth, nativeAuth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Kagi extract pipeline accepts URL input only.');
    }
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(request.source.url);
    } catch {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Kagi extract pipeline requires a valid HTTPS URL.');
    }
    if (parsedTarget.protocol !== 'https:') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Kagi v1 extract pipeline supports HTTPS URLs only.', false, this.name);
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: { pages: [{ url: sourceUrl }] },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['data'])) {
        throw malformedFetchResponse(this.name);
      }
      const item = findByUrl(response.body['data'], sourceUrl);
      if (item === undefined || typeof item['markdown'] !== 'string') {
        throw malformedFetchResponse(this.name);
      }
      const rawMarkdown = item['markdown'];
      const content = request.representation === 'text' ? markdownToPlainText(rawMarkdown) : rawMarkdown;
      const finalUrl = stringValue(item['url']) || sourceUrl;
      const title = normalizedText(item['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, finalUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const kagiRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'kagi',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [remoteFetchOperation('extract')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [...KAGI_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, KAGI_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validateKagiOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const apiVersion = (context.instance.options['api_version'] as KagiApiVersion | undefined) ?? 'v1';
    const defaultSearchBase = apiVersion === 'v0' ? DEFAULT_KAGI_V0_BASE_URL : DEFAULT_KAGI_BASE_URL;
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', defaultSearchBase);
    const search = new KagiSearchProvider({
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      apiVersion,
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    });
    const fetch: Record<string, FetchProvider> = {};
    if (apiVersion === 'v1') {
      const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_KAGI_BASE_URL);
      fetch['extract'] = new KagiExtractFetchProvider({
        apiKey: credential.value,
        ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
        transport: context.transports.http,
        ...(context.instance.fetch_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: fetchBase }),
        authMode: resolveOperationAuthMode(context.instance, 'fetch'),
        clock: context.clock,
      });
    }
    return { query: { search: asResultsProvider(search) }, fetch };
  },
};

function collectRedactions(
  auth: ReturnType<typeof buildAuthHeaders>,
  nativeAuth: { kind: 'header'; name: string; prefix?: string },
  apiKeys: readonly string[] | undefined,
  authMode: ProviderAuthMode | undefined,
  baseUrl: string | undefined,
  endpoint: string,
): string[] {
  const set = new Set<string>(auth.redactions);
  for (const key of apiKeys ?? []) {
    for (const entry of buildAuthHeaders(key, nativeAuth, authMode).redactions) {
      set.add(entry);
    }
  }
  if (baseUrl !== undefined) {
    set.add(baseUrl);
    set.add(endpoint);
  }
  return [...set];
}

function freshnessAfterDate(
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
