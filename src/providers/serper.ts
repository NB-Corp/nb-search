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
  resolveRootEndpoint,
  stringValue,
  truncateFetchContent,
  validateEndpointBaseUrl,
  wrapFetchProviderError,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_SERPER_SEARCH_BASE_URL = 'https://google.serper.dev';
export const DEFAULT_SERPER_SCRAPE_BASE_URL = 'https://scrape.serper.dev';
const SERPER_OPTION_KEYS = ['gl', 'hl'] as const;
const RELATIVE_DATE_PATTERN = /\b(?:ago|yesterday|today|just now|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/iu;

export interface SerperSearchProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  gl?: string;
  hl?: string;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export interface SerperScrapeProviderOptions {
  apiKey: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  clock?: () => Date;
}

export function validateSerperOptions(options: Readonly<Record<string, unknown>>): void {
  for (const key of SERPER_OPTION_KEYS) {
    const value = options[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '' || value.trim().length > 16)) {
      throw new NbSearchError('CONFIGURATION_ERROR', `Serper option ${key} must be a nonempty string up to 16 characters.`);
    }
  }
}

class SerperQueryProviderBase implements SearchProvider {
  readonly name = 'serper' as const;
  readonly provider_id = 'serper' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly gl?: string;
  private readonly hl?: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(
    private readonly options: SerperSearchProviderOptions,
    private readonly mode: 'search' | 'news',
  ) {
    this.provider_instance_id = options.providerInstanceId ?? 'serper.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_SERPER_SEARCH_BASE_URL;
    validateEndpointBaseUrl(base, 'Serper search base URL');
    this.endpoint = resolveEndpointPath(base, mode === 'news' ? '/news' : '/search');
    this.gl = options.gl?.trim() || undefined;
    this.hl = options.hl?.trim() || undefined;
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-KEY' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const tbs = mapTbs(request.freshness);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          q: request.query,
          num: Math.min(Math.max(1, request.limit), 100),
          ...(tbs === undefined ? {} : { tbs }),
          ...(this.gl === undefined ? {} : { gl: this.gl }),
          ...(this.hl === undefined ? {} : { hl: this.hl }),
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedSearchResponse(this.name);
      const listKey = this.mode === 'news' ? 'news' : 'organic';
      const rawRows = response.body[listKey];
      const rows = Array.isArray(rawRows)
        ? rawRows
        : rawRows === undefined && isRecord(response.body['searchParameters'])
          ? []
          : undefined;
      if (rows === undefined) throw malformedSearchResponse(this.name);

      const results: ProviderResult[] = [];
      for (const item of rows.slice(0, 100)) {
        if (!isRecord(item)) continue;
        const rawUrl = (stringValue(item['link']) || stringValue(item['url'])).trim();
        if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
        const snippet = normalizedText(item['snippet']);
        const publishedAt = parseAbsoluteDate(item['date']);
        const siteName = normalizedText(item['source']);
        results.push({
          title: normalizedText(item['title']),
          url: rawUrl,
          ...(snippet === '' ? {} : { snippet }),
          ...(publishedAt === undefined ? {} : { published_at: publishedAt }),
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

export class SerperSearchProvider extends SerperQueryProviderBase {
  constructor(options: SerperSearchProviderOptions) {
    super(options, 'search');
  }
}

export class SerperNewsProvider extends SerperQueryProviderBase {
  constructor(options: SerperSearchProviderOptions) {
    super(options, 'news');
  }
}

export class SerperScrapeFetchProvider implements FetchProvider {
  readonly name = 'serper' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: SerperScrapeProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_SERPER_SCRAPE_BASE_URL;
    validateEndpointBaseUrl(base, 'Serper scrape base URL');
    this.endpoint = resolveRootEndpoint(base, undefined, { ensureTrailingSlash: true });
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-KEY' }, options.authMode);
    this.redactions = collectRedactions(this.auth, options.apiKeys, options.authMode, options.baseUrl, this.endpoint);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Serper scrape pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: { url: sourceUrl, includeMarkdown: request.representation === 'markdown' },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedFetchResponse(this.name);
      const markdownField = typeof response.body['markdown'] === 'string' ? response.body['markdown'] : undefined;
      const textField = typeof response.body['text'] === 'string' ? response.body['text'] : undefined;
      let content: string | undefined;
      if (request.representation === 'markdown') {
        content = markdownField ?? textField;
      } else {
        content = textField ?? (markdownField === undefined ? undefined : markdownToPlainText(markdownField));
      }
      if (content === undefined) throw malformedFetchResponse(this.name);
      const metadata = isRecord(response.body['metadata']) ? response.body['metadata'] : undefined;
      const title = normalizedText(metadata?.['title'] ?? response.body['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, sourceUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const serperRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'serper',
    adapter_version: '1',
    query_operations: [
      { operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true },
      { operation_id: 'news', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true },
    ],
    fetch_operations: [remoteFetchOperation('scrape')],
    activation: { credential: 'required', endpoint: 'optional' },
    option_keys: [...SERPER_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, SERPER_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validateSerperOptions(instance.options);
  },
  create(context) {
    const credential = requireCredential(context);
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_SERPER_SEARCH_BASE_URL);
    const fetchBase = resolveOperationBaseUrl(context.instance, 'fetch', DEFAULT_SERPER_SCRAPE_BASE_URL);
    const gl = typeof context.instance.options['gl'] === 'string' ? context.instance.options['gl'] : undefined;
    const hl = typeof context.instance.options['hl'] === 'string' ? context.instance.options['hl'] : undefined;
    const searchShared: SerperSearchProviderOptions = {
      apiKey: credential.value,
      ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      authMode: resolveOperationAuthMode(context.instance, 'search'),
      ...(gl === undefined ? {} : { gl }),
      ...(hl === undefined ? {} : { hl }),
      providerInstanceId: context.instance_id,
      credentialSlotId: credential.credential_slot_id,
      clock: context.clock,
    };
    return {
      query: {
        search: asResultsProvider(new SerperSearchProvider(searchShared)),
        news: asResultsProvider(new SerperNewsProvider(searchShared)),
      },
      fetch: {
        scrape: new SerperScrapeFetchProvider({
          apiKey: credential.value,
          ...(credential.values === undefined ? {} : { apiKeys: credential.values }),
          transport: context.transports.http,
          ...(context.instance.fetch_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: fetchBase }),
          authMode: resolveOperationAuthMode(context.instance, 'fetch'),
          clock: context.clock,
        }),
      },
    };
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
    for (const entry of buildAuthHeaders(key, { kind: 'header', name: 'X-API-KEY' }, authMode).redactions) {
      set.add(entry);
    }
  }
  if (baseUrl !== undefined) {
    set.add(baseUrl);
    set.add(endpoint);
  }
  return [...set];
}

function mapTbs(freshness: Freshness | undefined): string | undefined {
  switch (freshness) {
    case 'pd': return 'qdr:d';
    case 'pw': return 'qdr:w';
    case 'pm': return 'qdr:m';
    case 'py': return 'qdr:y';
    default: return undefined;
  }
}

function parseAbsoluteDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || RELATIVE_DATE_PATTERN.test(trimmed)) return undefined;
  if (!/\b\d{4}\b/.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? trimmed : undefined;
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
