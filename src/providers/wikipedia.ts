import type { ProviderInstanceConfig } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { htmlToText } from '../fetch-security.ts';
import type { ProviderRegistration } from '../provider-registry.ts';
import type { HttpTransport } from '../transport.ts';
import type {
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
  assertSearchStatus,
  isRecord,
  malformedSearchResponse,
  normalizedText,
  resolveEndpointPath,
  validateEndpointBaseUrl,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_WIKIPEDIA_BASE_URL = 'https://en.wikipedia.org';
const WIKIPEDIA_LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;
const WIKIPEDIA_OPTION_KEYS = ['language'] as const;

export interface WikipediaProviderOptions {
  transport: HttpTransport;
  baseUrl?: string;
  language?: string;
  providerInstanceId?: ProviderInstanceId;
  clock?: () => Date;
}

export function validateWikipediaLanguage(value: unknown): string {
  if (typeof value !== 'string' || !WIKIPEDIA_LANGUAGE_PATTERN.test(value)) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Wikipedia option language must match /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.');
  }
  return value;
}

export function validateWikipediaOptions(options: Readonly<Record<string, unknown>>): void {
  if (options['language'] !== undefined) {
    validateWikipediaLanguage(options['language']);
  }
}

export class WikipediaSearchProvider implements SearchProvider {
  readonly name = 'wikipedia' as const;
  readonly provider_id = 'wikipedia' as const;
  readonly provider_instance_id: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly articleOrigin: string;

  constructor(private readonly options: WikipediaProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'wikipedia.default';
    const language = options.language === undefined ? 'en' : validateWikipediaLanguage(options.language);
    const effectiveBase = options.baseUrl ?? `https://${language}.wikipedia.org`;
    const parsedBase = validateEndpointBaseUrl(effectiveBase, 'Wikipedia base URL');
    this.articleOrigin = parsedBase.origin;
    this.endpoint = resolveEndpointPath(effectiveBase, '/w/api.php');
    this.redactions = options.baseUrl === undefined ? [] : [options.baseUrl, this.endpoint];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const url = new URL(this.endpoint);
      url.searchParams.set('action', 'query');
      url.searchParams.set('list', 'search');
      url.searchParams.set('format', 'json');
      url.searchParams.set('utf8', '1');
      url.searchParams.set('srsearch', request.query);
      url.searchParams.set('srlimit', String(Math.min(Math.max(1, request.limit), 50)));
      const response = await this.options.transport.send<unknown>({
        url: url.toString(),
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'nb-search/0.6.0 (https://github.com/nb-corp/nb-search)',
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !isRecord(response.body['query']) || !Array.isArray(response.body['query']['search'])) {
        throw malformedSearchResponse(this.name);
      }
      const results: ProviderResult[] = [];
      for (const item of response.body['query']['search'].slice(0, 100)) {
        if (!isRecord(item) || typeof item['title'] !== 'string') continue;
        const rawTitle = item['title'].trim();
        if (rawTitle === '') continue;
        const articleUrl = `${this.articleOrigin}/wiki/${encodeURIComponent(rawTitle.replace(/ /g, '_'))}`;
        if (normalizeUrl(articleUrl) === undefined) continue;
        const snippet = typeof item['snippet'] === 'string'
          ? normalizedText(htmlToText(stripInlineTags(item['snippet'])).content)
          : '';
        results.push({
          title: normalizedText(rawTitle),
          url: articleUrl,
          ...(snippet === '' ? {} : { snippet }),
          site_name: 'Wikipedia',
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

export const wikipediaRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'wikipedia',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [],
    activation: { credential: 'none', endpoint: 'optional' },
    option_keys: [...WIKIPEDIA_OPTION_KEYS],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, WIKIPEDIA_OPTION_KEYS);
    validateConfiguredBaseUrls(instance);
    validateWikipediaOptions(instance.options);
  },
  create(context) {
    const customBase = context.instance.search_base_url ?? context.instance.base_url;
    const language = typeof context.instance.options['language'] === 'string'
      ? context.instance.options['language']
      : undefined;
    const search = new WikipediaSearchProvider({
      transport: context.transports.http,
      ...(customBase === undefined ? {} : { baseUrl: customBase }),
      ...(language === undefined ? {} : { language }),
      providerInstanceId: context.instance_id,
      clock: context.clock,
    });
    return { query: { search: asResultsProvider(search) }, fetch: {} };
  },
};

function stripInlineTags(html: string): string {
  return html.replace(/<\/?(?:span|b|strong|em|i|mark|code|u|s|sub|sup)\b[^>]*>/gi, '');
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
