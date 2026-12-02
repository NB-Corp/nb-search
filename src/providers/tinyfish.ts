import type { ProviderAuthMode } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { htmlToText } from '../fetch-security.ts';
import { TINYFISH_FETCH_ORIGIN, TINYFISH_SEARCH_ORIGIN } from '../provider-origins.ts';
import type { HttpTransport } from '../transport.ts';
import type {
  CredentialSlotId,
  FetchProvider,
  FetchProviderRequest,
  FetchProviderResult,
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
  resolveRootEndpoint,
  stringValue,
  truncateFetchContent,
  validateEndpointBaseUrl,
  wrapFetchProviderError,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_TINYFISH_SEARCH_BASE_URL = TINYFISH_SEARCH_ORIGIN;
export const DEFAULT_TINYFISH_FETCH_BASE_URL = TINYFISH_FETCH_ORIGIN;
const DEFAULT_PURPOSE = 'web search';
const DEFAULT_LOCATION = 'US';
const DEFAULT_LANGUAGE = 'en';

export interface TinyFishSearchProviderOptions {
  apiKey: string;
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  purpose?: string;
  location?: string;
  language?: string;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export interface TinyFishFetchProviderOptions {
  apiKey: string;
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  clock?: () => Date;
}

export function validateTinyFishOptions(options: Readonly<Record<string, unknown>>): void {
  for (const [key, max] of [['purpose', 128], ['location', 32], ['language', 32]] as const) {
    const value = options[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '' || value.trim().length > max)) {
      throw new NbSearchError('CONFIGURATION_ERROR', `TinyFish option ${key} must be a nonempty string up to ${String(max)} characters.`);
    }
  }
}

export class TinyFishSearchProvider implements SearchProvider {
  readonly name = 'tinyfish' as const;
  readonly provider_id = 'tinyfish' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly baseUrl: string;
  private readonly purpose: string;
  private readonly location: string;
  private readonly language: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: TinyFishSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'tinyfish.default';
    this.credential_slot_id = options.credentialSlotId;
    this.baseUrl = options.baseUrl ?? DEFAULT_TINYFISH_SEARCH_BASE_URL;
    validateEndpointBaseUrl(this.baseUrl, 'TinyFish search base URL');
    this.purpose = options.purpose?.trim() || DEFAULT_PURPOSE;
    this.location = options.location?.trim() || DEFAULT_LOCATION;
    this.language = options.language?.trim() || DEFAULT_LANGUAGE;
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = [
      ...this.auth.redactions,
      ...(options.baseUrl === undefined ? [] : [options.baseUrl]),
    ];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const url = resolveRootEndpoint(this.baseUrl, {
        query: request.query,
        purpose: this.purpose,
        location: this.location,
        language: this.language,
      }, { ensureTrailingSlash: true });
      const response = await this.options.transport.send<unknown>({
        url,
        method: 'GET',
        headers: { Accept: 'application/json', ...this.auth.headers },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      return parseTinyFishSearchResults(response.body, request.limit, this.name);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export class TinyFishFetchProvider implements FetchProvider {
  readonly name = 'tinyfish' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: TinyFishFetchProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_TINYFISH_FETCH_BASE_URL;
    this.endpoint = resolveRootEndpoint(base, undefined, { ensureTrailingSlash: true });
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-API-Key' }, options.authMode);
    this.redactions = [
      ...this.auth.redactions,
      ...(options.baseUrl === undefined ? [] : [options.baseUrl, this.endpoint]),
    ];
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The TinyFish fetch pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const format = request.representation === 'markdown' ? 'markdown' : 'html';
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: { urls: [sourceUrl], format, links: false },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      return parseTinyFishFetchResponse(response.body, request, sourceUrl, this.name);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

function parseTinyFishSearchResults(body: unknown, limit: number, provider: 'tinyfish'): ProviderResult[] {
  const rows = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body['results'])
      ? body['results']
      : isRecord(body) && Array.isArray(body['data'])
        ? body['data']
        : isRecord(body) && isRecord(body['data']) && Array.isArray(body['data']['results'])
          ? body['data']['results']
          : undefined;
  if (rows === undefined) throw malformedSearchResponse(provider);
  const results: ProviderResult[] = [];
  for (const item of rows.slice(0, 100)) {
    if (!isRecord(item)) continue;
    const rawUrl = (stringValue(item['url']) || stringValue(item['link'])).trim();
    if (rawUrl === '' || normalizeUrl(rawUrl) === undefined) continue;
    const snippet = normalizedText(item['snippet'] ?? item['description'] ?? item['content'] ?? item['summary']);
    const publishedAt = normalizedText(item['published_at'] ?? item['publishedDate'] ?? item['date']);
    results.push({
      title: normalizedText(item['title']),
      url: rawUrl,
      ...(snippet === '' ? {} : { snippet }),
      ...(publishedAt === '' ? {} : { published_at: publishedAt }),
    });
    if (results.length >= limit) break;
  }
  return results;
}

function parseTinyFishFetchResponse(
  body: unknown,
  request: FetchProviderRequest,
  sourceUrl: string,
  provider: 'tinyfish',
): FetchProviderResult {
  if (!isRecord(body)) throw malformedFetchResponse(provider);
  const list = Array.isArray(body['results'])
    ? body['results']
    : Array.isArray(body['data'])
      ? body['data']
      : Array.isArray(body['pages'])
        ? body['pages']
        : undefined;
  const item = list !== undefined ? matchByUrl(list, sourceUrl) : body;
  if (item === undefined || !isRecord(item)) {
    const errors = Array.isArray(body['errors']) ? body['errors'] : [];
    const firstError = errors.find(isRecord);
    if (firstError !== undefined) {
      const httpStatus = extractHttpStatus(firstError);
      if (httpStatus !== undefined) throw fetchHttpError(httpStatus, provider);
      throw new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} did not return usable fetch content.`, false, provider);
    }
    throw malformedFetchResponse(provider);
  }
  if (item['status'] === 'error' || item['success'] === false || typeof item['error'] === 'string') {
    const httpStatus = extractHttpStatus(item);
    if (httpStatus !== undefined) throw fetchHttpError(httpStatus, provider);
    throw new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} did not return usable fetch content.`, false, provider);
  }

  const markdownField = typeof item['markdown'] === 'string' ? item['markdown'] : undefined;
  const htmlField = typeof item['html'] === 'string' ? item['html'] : undefined;
  const textField = typeof item['text'] === 'string' ? item['text'] : undefined;
  const contentField = typeof item['content'] === 'string' ? item['content'] : undefined;
  const raw = request.representation === 'markdown'
    ? (markdownField ?? contentField ?? textField ?? htmlField)
    : (htmlField ?? contentField ?? textField ?? markdownField);
  if (raw === undefined) throw malformedFetchResponse(provider);

  let title = normalizedText(item['title']);
  let normalizedContent = raw;
  const declaredFormat = typeof item['format'] === 'string' ? item['format'].toLowerCase() : '';
  const looksLikeHtml = declaredFormat === 'html'
    || htmlField !== undefined
    || /<(?:!doctype|html|head|body|div|p|article|main|section|h[1-6]|script|style)\b/i.test(raw);
  if (request.representation === 'text') {
    if (looksLikeHtml) {
      const converted = htmlToText(raw);
      normalizedContent = converted.content;
      if (title === '' && converted.title !== undefined) title = converted.title;
    } else if (declaredFormat === 'markdown' || markdownField !== undefined || textField === undefined) {
      normalizedContent = markdownToPlainText(raw);
    }
  } else if (markdownField === undefined && contentField === undefined && looksLikeHtml) {
    const converted = htmlToText(raw);
    normalizedContent = converted.content;
    if (title === '' && converted.title !== undefined) title = converted.title;
  }

  const finalUrl = stringValue(item['final_url']) || stringValue(item['url']) || sourceUrl;
  const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
  return truncateFetchContent(request, finalUrl, normalizedContent, contentType, title);
}

function matchByUrl(items: readonly unknown[], sourceUrl: string): Record<string, unknown> | undefined {
  const normalizedTarget = normalizeUrl(sourceUrl);
  const records = items.filter(isRecord);
  const exact = records.find((item) => {
    const candidate = stringValue(item['url']);
    return candidate === sourceUrl || (normalizedTarget !== undefined && normalizeUrl(candidate) === normalizedTarget);
  });
  return exact ?? records[0];
}

function extractHttpStatus(item: Record<string, unknown>): number | undefined {
  const candidate = item['http_status_code'] ?? item['http_status'] ?? item['status_code'];
  return typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599 ? candidate : undefined;
}
