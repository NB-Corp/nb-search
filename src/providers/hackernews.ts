import type { ProviderInstanceConfig } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { htmlToText } from '../fetch-security.ts';
import type { ProviderRegistration } from '../provider-registry.ts';
import type { HttpTransport } from '../transport.ts';
import type {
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
  assertSearchStatus,
  isRecord,
  malformedSearchResponse,
  normalizedText,
  resolveEndpointPath,
  resolveOperationBaseUrl,
  stringValue,
  validateEndpointBaseUrl,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_HACKERNEWS_BASE_URL = 'https://hn.algolia.com';

export interface HackerNewsProviderOptions {
  transport: HttpTransport;
  baseUrl?: string;
  providerInstanceId?: ProviderInstanceId;
  clock?: () => Date;
}

export class HackerNewsSearchProvider implements SearchProvider {
  readonly name = 'hackernews' as const;
  readonly provider_id = 'hackernews' as const;
  readonly provider_instance_id: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;

  constructor(private readonly options: HackerNewsProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'hackernews.default';
    const base = options.baseUrl ?? DEFAULT_HACKERNEWS_BASE_URL;
    validateEndpointBaseUrl(base, 'Hacker News base URL');
    this.endpoint = resolveEndpointPath(base, '/api/v1/search');
    this.redactions = options.baseUrl === undefined ? [] : [options.baseUrl, this.endpoint];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const url = new URL(this.endpoint);
      url.searchParams.set('query', request.query);
      url.searchParams.set('hitsPerPage', String(Math.min(Math.max(1, request.limit), 50)));
      url.searchParams.set('tags', 'story');
      const cutoffEpoch = freshnessCutoffEpoch(request.freshness, request.request_time_utc, this.options.clock);
      if (cutoffEpoch !== undefined) {
        url.searchParams.set('numericFilters', `created_at_i>${String(cutoffEpoch)}`);
      }
      const response = await this.options.transport.send<unknown>({
        url: url.toString(),
        method: 'GET',
        headers: { Accept: 'application/json' },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['hits'])) {
        throw malformedSearchResponse(this.name);
      }
      const results: ProviderResult[] = [];
      for (const item of response.body['hits'].slice(0, 100)) {
        if (!isRecord(item)) continue;
        const objectId = stringValue(item['objectID']).trim();
        const rawExternalUrl = stringValue(item['url']).trim();
        const urlCandidate = rawExternalUrl !== '' && normalizeUrl(rawExternalUrl) !== undefined
          ? rawExternalUrl
          : objectId !== ''
            ? `https://news.ycombinator.com/item?id=${encodeURIComponent(objectId)}`
            : '';
        if (urlCandidate === '' || normalizeUrl(urlCandidate) === undefined) continue;
        const title = normalizedText(item['title']) || normalizedText(item['story_title']);
        const rawStoryText = typeof item['story_text'] === 'string' ? normalizedText(htmlToText(item['story_text']).content) : '';
        const snippet = rawStoryText || formatStoryMeta(item);
        const publishedAt = normalizedText(item['created_at']);
        results.push({
          title,
          url: urlCandidate,
          ...(snippet === '' ? {} : { snippet }),
          ...(publishedAt === '' ? {} : { published_at: publishedAt }),
          site_name: 'Hacker News',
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

export const hackernewsRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'hackernews',
    adapter_version: '1',
    query_operations: [{ operation_id: 'search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, built_in_async: true }],
    fetch_operations: [],
    activation: { credential: 'none', endpoint: 'optional' },
    option_keys: [],
  },
  validate(instanceId, instance) {
    validateKnownOptions(instanceId, instance, []);
    validateConfiguredBaseUrls(instance);
  },
  create(context) {
    const searchBase = resolveOperationBaseUrl(context.instance, 'search', DEFAULT_HACKERNEWS_BASE_URL);
    const search = new HackerNewsSearchProvider({
      transport: context.transports.http,
      ...(context.instance.search_base_url === undefined && context.instance.base_url === undefined ? {} : { baseUrl: searchBase }),
      providerInstanceId: context.instance_id,
      clock: context.clock,
    });
    return { query: { search: asResultsProvider(search) }, fetch: {} };
  },
};

function freshnessCutoffEpoch(
  freshness: Freshness | undefined,
  requestTimeUtc: string | undefined,
  clock?: () => Date,
): number | undefined {
  const days = freshness === 'pd' ? 1 : freshness === 'pw' ? 7 : freshness === 'pm' ? 30 : freshness === 'py' ? 365 : undefined;
  if (days === undefined) return undefined;
  const parsed = requestTimeUtc === undefined ? Number.NaN : Date.parse(requestTimeUtc);
  const baseMs = Number.isFinite(parsed) ? parsed : (clock?.() ?? new Date()).getTime();
  return Math.floor((baseMs - days * 86_400_000) / 1000);
}

function formatStoryMeta(item: Record<string, unknown>): string {
  const parts: string[] = [];
  const author = normalizedText(item['author']);
  if (author !== '') parts.push(`by ${author}`);
  if (typeof item['points'] === 'number' && Number.isFinite(item['points'])) parts.push(`${String(item['points'])} points`);
  if (typeof item['num_comments'] === 'number' && Number.isFinite(item['num_comments'])) parts.push(`${String(item['num_comments'])} comments`);
  return parts.length === 0 ? '' : `Hacker News story (${parts.join(', ')})`;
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
