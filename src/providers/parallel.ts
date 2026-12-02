import type { ProviderAuthMode } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { PARALLEL_ORIGIN } from '../provider-origins.ts';
import type { JsonTransport } from '../transport.ts';
import type {
  CredentialSlotId,
  FetchProvider,
  FetchProviderRequest,
  FetchProviderResult,
  Freshness,
  ProviderInstanceId,
  ProviderResult,
  ProviderSearchRequest,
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
  stringValue,
  truncateFetchContent,
  wrapFetchProviderError,
  wrapProviderError,
} from './http-adapter.ts';

export const PARALLEL_SEARCH_URL = `${PARALLEL_ORIGIN}/v1/search`;
export const PARALLEL_EXTRACT_URL = `${PARALLEL_ORIGIN}/v1/extract`;
const PARALLEL_MODES = new Set(['turbo', 'fast', 'basic', 'advanced']);

export interface ParallelProviderOptions {
  apiKey: string;
  transport: JsonTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  mode?: 'turbo' | 'fast' | 'basic' | 'advanced';
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export function validateParallelOptions(options: Readonly<Record<string, unknown>>): void {
  if (options['mode'] !== undefined && (typeof options['mode'] !== 'string' || !PARALLEL_MODES.has(options['mode']))) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Parallel option mode must be one of turbo, fast, basic, or advanced.');
  }
}

export class ParallelSearchProvider implements SearchProvider {
  readonly name = 'parallel' as const;
  readonly provider_id = 'parallel' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly mode: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: ParallelProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'parallel.default';
    this.credential_slot_id = options.credentialSlotId;
    this.endpoint = options.baseUrl === undefined
      ? PARALLEL_SEARCH_URL
      : resolveEndpointPath(options.baseUrl, '/v1/search');
    this.mode = options.mode ?? 'fast';
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = [...this.auth.redactions, this.endpoint, ...(options.baseUrl === undefined ? [] : [options.baseUrl])];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const afterDate = freshnessAfterDate(request.freshness, this.options.clock ?? (() => new Date()));
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          objective: request.query,
          search_queries: [request.query],
          mode: this.mode,
          advanced_settings: {
            max_results: Math.min(request.limit, 20),
            ...(afterDate === undefined ? {} : { source_policy: { after_date: afterDate } }),
          },
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['results'])) throw malformedSearchResponse(this.name);
      const results: ProviderResult[] = [];
      for (const item of response.body['results'].slice(0, 100)) {
        if (!isRecord(item) || typeof item['url'] !== 'string') continue;
        const url = item['url'].trim();
        if (normalizeUrl(url) === undefined) continue;
        const publishDate = normalizedText(item['publish_date']);
        results.push({
          title: normalizedText(item['title']),
          url,
          snippet: excerpts(item['excerpts']) || normalizedText(item['excerpt']) || normalizedText(item['snippet']),
          ...(publishDate === '' ? {} : { published_at: publishDate }),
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

export class ParallelExtractFetchProvider implements FetchProvider {
  readonly name = 'parallel' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: Omit<ParallelProviderOptions, 'mode'>) {
    this.endpoint = options.baseUrl === undefined
      ? PARALLEL_EXTRACT_URL
      : resolveEndpointPath(options.baseUrl, '/v1/extract');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = [...this.auth.redactions, this.endpoint, ...(options.baseUrl === undefined ? [] : [options.baseUrl])];
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Parallel extract pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          urls: [sourceUrl],
          advanced_settings: {
            full_content: { max_chars_per_result: request.max_content_chars },
            links: false,
          },
        },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedFetchResponse(this.name);
      const results = Array.isArray(response.body['results']) ? response.body['results'].filter(isRecord) : [];
      const errors = Array.isArray(response.body['errors']) ? response.body['errors'].filter(isRecord) : [];
      const normalizedTarget = normalizeUrl(sourceUrl);
      const matchedResult = results.find((item) => matchesUrl(item['url'], sourceUrl, normalizedTarget))
        ?? (results.length === 1 ? results[0] : undefined);
      if (matchedResult === undefined) {
        const matchedError = errors.find((item) => matchesUrl(item['url'], sourceUrl, normalizedTarget)) ?? errors[0];
        if (matchedError !== undefined) {
          const httpStatus = matchedError['http_status_code'];
          if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
            throw fetchHttpError(httpStatus, this.name);
          }
          throw new NbSearchError('PROVIDER_UNAVAILABLE', 'parallel did not return usable extract content.', false, this.name);
        }
        throw malformedFetchResponse(this.name);
      }
      const rawFullContent = typeof matchedResult['full_content'] === 'string' ? matchedResult['full_content'] : undefined;
      const rawExcerpts = Array.isArray(matchedResult['excerpts'])
        ? matchedResult['excerpts'].filter((item): item is string => typeof item === 'string' && item.trim() !== '').join('\n\n')
        : undefined;
      const rawContent = rawFullContent ?? rawExcerpts;
      if (rawContent === undefined) throw malformedFetchResponse(this.name);
      const content = request.representation === 'text' ? markdownToPlainText(rawContent) : rawContent;
      const finalUrl = stringValue(matchedResult['url']) || sourceUrl;
      const title = normalizedText(matchedResult['title']);
      const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
      return truncateFetchContent(request, finalUrl, content, contentType, title);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

function matchesUrl(candidate: unknown, sourceUrl: string, normalizedTarget: string | undefined): boolean {
  if (typeof candidate !== 'string') return false;
  return candidate === sourceUrl || (normalizedTarget !== undefined && normalizeUrl(candidate) === normalizedTarget);
}

function freshnessAfterDate(freshness: Freshness | undefined, clock: () => Date): string | undefined {
  const days = freshness === 'pd' ? 1 : freshness === 'pw' ? 7 : freshness === 'pm' ? 30 : freshness === 'py' ? 365 : undefined;
  return days === undefined ? undefined : new Date(clock().getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

function excerpts(value: unknown): string {
  return Array.isArray(value) ? value.map(normalizedText).filter(Boolean).join(' … ') : '';
}
