import { NbSearchError } from '../errors.ts';
import type { JsonTransport } from '../transport.ts';
import type { Hint, ProviderInstanceId, ProviderResult, ProviderSearchRequest, ProviderSearchResponse, SearchProvider } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  SEARCH_RESPONSE_MAX_BYTES,
  assertSearchStatus,
  isRecord,
  malformedSearchResponse,
  normalizedText,
  resolveEndpointPath,
  wrapProviderError,
} from './http-adapter.ts';

export interface SearxngProviderOptions {
  baseUrl: string;
  transport: JsonTransport;
  providerInstanceId?: ProviderInstanceId;
  clock?: () => Date;
}

export class SearxngSearchProvider implements SearchProvider {
  readonly name = 'searxng' as const;
  readonly provider_id = 'searxng' as const;
  readonly provider_instance_id: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;

  constructor(private readonly options: SearxngProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'searxng.default';
    this.endpoint = resolveSearxngUrl(options.baseUrl);
    this.redactions = [options.baseUrl, this.endpoint];
  }

  async search(request: ProviderSearchRequest): Promise<ProviderSearchResponse> {
    try {
      const url = new URL(this.endpoint);
      url.searchParams.set('q', request.query);
      url.searchParams.set('format', 'json');
      const response = await this.options.transport.send<unknown>({
        url: url.toString(),
        method: 'GET',
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['results'])) throw malformedSearchResponse(this.name);
      const unresponsive = normalizeUnresponsive(response.body['unresponsive_engines']);
      if (response.body['unresponsive_engines'] !== undefined && !Array.isArray(response.body['unresponsive_engines'])) throw malformedSearchResponse(this.name);
      const distribution = new Map<string, number>();
      const results: ProviderResult[] = [];
      for (const item of response.body['results'].slice(0, 100)) {
        if (!isRecord(item) || typeof item['url'] !== 'string') continue;
        const itemUrl = item['url'].trim();
        if (normalizeUrl(itemUrl) === undefined) continue;
        const engines = engineNames(item);
        for (const engine of engines) distribution.set(engine, (distribution.get(engine) ?? 0) + 1);
        const attribution = engines.join(', ');
        const snippet = normalizedText(item['content']) || normalizedText(item['snippet']);
        const published = normalizedText(item['publishedDate']);
        results.push({
          title: normalizedText(item['title']),
          url: itemUrl,
          snippet: attribution === '' ? snippet : `[${attribution}]${snippet === '' ? '' : ` ${snippet}`}`,
          ...(attribution === '' ? {} : { metadata: { engine: attribution } }),
          ...(published === '' ? {} : { published_at: published }),
        });
        if (results.length >= request.limit) break;
      }
      if (results.length === 0 && unresponsive.length > 0) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'searxng search engines were unresponsive.', true, this.name, { data: { unresponsive_engines: unresponsive } });
      }
      const hints: Hint[] = unresponsive.length === 0 ? [] : [{
        code: 'SEARXNG_UNRESPONSIVE_ENGINES',
        message: 'Some SearXNG engines were unresponsive.',
        data: {
          unresponsive_engines: unresponsive,
          engine_distribution: Object.fromEntries([...distribution.entries()].sort(([left], [right]) => left.localeCompare(right))),
        },
      }];
      return { results, ...(hints.length === 0 ? {} : { hints }) };
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export function validateSearxngBaseUrl(value: string): void {
  resolveSearxngUrl(value);
}

export function resolveSearxngUrl(value: string): string {
  return resolveEndpointPath(value, '/search');
}

function engineNames(item: Record<string, unknown>): string[] {
  const direct = normalizedText(item['engine']);
  if (direct !== '') return [direct];
  return Array.isArray(item['engines']) ? [...new Set(item['engines'].map(normalizedText).filter(Boolean))] : [];
}

function normalizeUnresponsive(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): string[] => {
    if (typeof item === 'string') return item.trim() === '' ? [] : [item.trim()];
    if (!Array.isArray(item)) return [];
    const engine = normalizedText(item[0]);
    const reason = normalizedText(item[1]);
    return engine === '' ? [] : [`${engine}${reason === '' ? '' : `: ${reason}`}`];
  });
}
