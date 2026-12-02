import type { ProviderAuthMode } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { htmlToText } from '../fetch-security.ts';
import { KEENABLE_ORIGIN } from '../provider-origins.ts';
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
  resolveEndpointPath,
  stringValue,
  truncateFetchContent,
  validateEndpointBaseUrl,
  wrapFetchProviderError,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_KEENABLE_BASE_URL = KEENABLE_ORIGIN;
const DEFAULT_KEENABLE_MODE = 'pro';
const DEFAULT_KEENABLE_CLIENT_TITLE = 'nb-search';

export interface KeenableProviderOptions {
  apiKey?: string;
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  mode?: string;
  clientTitle?: string;
  allowPublicFallback?: boolean;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export function isOfficialKeenableBase(baseUrl: string | undefined): boolean {
  const effective = baseUrl ?? DEFAULT_KEENABLE_BASE_URL;
  const parsed = validateEndpointBaseUrl(effective, 'Keenable base URL');
  return parsed.origin === KEENABLE_ORIGIN && /^\/?$/u.test(parsed.pathname);
}

export function canUseKeenablePublicMode(baseUrl: string | undefined, allowPublicFallback: boolean): boolean {
  return allowPublicFallback || isOfficialKeenableBase(baseUrl);
}

export function validateKeenableOptions(options: Readonly<Record<string, unknown>>): void {
  if (options['mode'] !== undefined) {
    if (typeof options['mode'] !== 'string' || options['mode'].trim() === '' || options['mode'].trim().length > 32) {
      throw new NbSearchError('CONFIGURATION_ERROR', 'Keenable option mode must be a nonempty string up to 32 characters.');
    }
  }
  if (options['client_title'] !== undefined) {
    if (typeof options['client_title'] !== 'string' || options['client_title'].trim() === '' || options['client_title'].trim().length > 128) {
      throw new NbSearchError('CONFIGURATION_ERROR', 'Keenable option client_title must be a nonempty string up to 128 characters.');
    }
  }
  if (options['allow_public_fallback'] !== undefined && typeof options['allow_public_fallback'] !== 'boolean') {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Keenable option allow_public_fallback must be a boolean.');
  }
}

export class KeenableSearchProvider implements SearchProvider {
  readonly name = 'keenable' as const;
  readonly provider_id = 'keenable' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly mode: string;
  private readonly clientTitle: string;
  private readonly keyed: boolean;
  private readonly auth: ReturnType<typeof buildAuthHeaders> | undefined;

  constructor(private readonly options: KeenableProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'keenable.default';
    this.credential_slot_id = options.credentialSlotId;
    const base = options.baseUrl ?? DEFAULT_KEENABLE_BASE_URL;
    validateEndpointBaseUrl(base, 'Keenable base URL');
    this.keyed = options.apiKey !== undefined;
    if (!this.keyed && !canUseKeenablePublicMode(base, options.allowPublicFallback === true)) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'Keenable public mode requires the official endpoint or allow_public_fallback=true.');
    }
    this.endpoint = resolveEndpointPath(base, this.keyed ? '/v1/search' : '/v1/search/public');
    this.mode = options.mode?.trim() || DEFAULT_KEENABLE_MODE;
    this.clientTitle = options.clientTitle?.trim() || DEFAULT_KEENABLE_CLIENT_TITLE;
    this.auth = this.keyed
      ? buildAuthHeaders(options.apiKey!, { kind: 'header', name: 'X-API-Key' }, options.authMode)
      : undefined;
    this.redactions = [
      ...(this.auth?.redactions ?? []),
      ...(options.baseUrl === undefined ? [] : [options.baseUrl, this.endpoint]),
    ];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(this.auth === undefined ? { 'X-Keenable-Title': this.clientTitle } : this.auth.headers),
      };
      const body = this.keyed
        ? { query: request.query, max_results: Math.min(request.limit, 20), mode: this.mode }
        : { query: request.query, max_results: Math.min(request.limit, 20) };
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers,
        body,
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        ...(this.auth === undefined ? {} : { redirect: 'manual' as const, auth_injection: this.auth.auth_injection }),
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      return parseKeenableSearchResults(response.body, request.limit, this.name);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export class KeenableFetchProvider implements FetchProvider {
  readonly name = 'keenable' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly clientTitle: string;
  private readonly keyed: boolean;
  private readonly auth: ReturnType<typeof buildAuthHeaders> | undefined;

  constructor(private readonly options: KeenableProviderOptions) {
    const base = options.baseUrl ?? DEFAULT_KEENABLE_BASE_URL;
    validateEndpointBaseUrl(base, 'Keenable base URL');
    this.keyed = options.apiKey !== undefined;
    if (!this.keyed && !canUseKeenablePublicMode(base, options.allowPublicFallback === true)) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'Keenable public mode requires the official endpoint or allow_public_fallback=true.');
    }
    this.endpoint = resolveEndpointPath(base, this.keyed ? '/v1/fetch' : '/v1/fetch/public');
    this.clientTitle = options.clientTitle?.trim() || DEFAULT_KEENABLE_CLIENT_TITLE;
    this.auth = this.keyed
      ? buildAuthHeaders(options.apiKey!, { kind: 'header', name: 'X-API-Key' }, options.authMode)
      : undefined;
    this.redactions = [
      ...(this.auth?.redactions ?? []),
      ...(options.baseUrl === undefined ? [] : [options.baseUrl, this.endpoint]),
    ];
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The Keenable fetch pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(this.auth === undefined ? { 'X-Keenable-Title': this.clientTitle } : this.auth.headers),
      };
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers,
        body: { urls: [sourceUrl] },
        response_type: 'json',
        max_response_bytes: request.max_response_bytes,
        ...(this.auth === undefined ? {} : { redirect: 'manual' as const, auth_injection: this.auth.auth_injection }),
        signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      return parseKeenableFetchResponse(response.body, request, sourceUrl, this.name);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

function parseKeenableSearchResults(body: unknown, limit: number, provider: 'keenable'): ProviderResult[] {
  const rows = extractResultArray(body);
  if (rows === undefined) throw malformedSearchResponse(provider);
  const results: ProviderResult[] = [];
  for (const item of rows.slice(0, 100)) {
    if (!isRecord(item)) continue;
    const rawUrl = stringValue(item['url']) || stringValue(item['link']);
    const trimmed = rawUrl.trim();
    if (trimmed === '' || normalizeUrl(trimmed) === undefined) continue;
    const snippet = normalizedText(item['snippet'])
      || normalizedText(item['content'])
      || normalizedText(item['description'])
      || normalizedText(item['summary'])
      || joinTextArray(item['excerpts']);
    const publishedAt = normalizedText(item['published_at'] ?? item['publishedDate'] ?? item['publish_date'] ?? item['date']);
    results.push({
      title: normalizedText(item['title']),
      url: trimmed,
      ...(snippet === '' ? {} : { snippet }),
      ...(publishedAt === '' ? {} : { published_at: publishedAt }),
    });
    if (results.length >= limit) break;
  }
  return results;
}

function parseKeenableFetchResponse(
  body: unknown,
  request: FetchProviderRequest,
  sourceUrl: string,
  provider: 'keenable',
): FetchProviderResult {
  if (!isRecord(body)) throw malformedFetchResponse(provider);
  const list = Array.isArray(body['results'])
    ? body['results']
    : Array.isArray(body['data'])
      ? body['data']
      : Array.isArray(body['documents'])
        ? body['documents']
        : undefined;
  const item = list !== undefined ? findMatchingItem(list, sourceUrl) : isRecord(body['result']) ? body['result'] : body;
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
  const contentField = typeof item['content'] === 'string' ? item['content'] : undefined;
  const textField = typeof item['text'] === 'string' ? item['text'] : undefined;
  const rawContentField = typeof item['raw_content'] === 'string' ? item['raw_content'] : undefined;
  const htmlField = typeof item['html'] === 'string' ? item['html'] : undefined;
  const chosen = markdownField ?? contentField ?? rawContentField ?? textField ?? htmlField;
  if (chosen === undefined) throw malformedFetchResponse(provider);

  let finalContent = chosen;
  let title = normalizedText(item['title']);
  if (request.representation === 'text') {
    if (textField !== undefined && markdownField === undefined) {
      finalContent = textField;
    } else if (htmlField !== undefined && markdownField === undefined && contentField === undefined) {
      const converted = htmlToText(htmlField);
      finalContent = converted.content;
      if (title === '' && converted.title !== undefined) title = converted.title;
    } else {
      finalContent = markdownToPlainText(chosen);
    }
  }
  const finalUrl = stringValue(item['final_url']) || stringValue(item['url']) || sourceUrl;
  const contentType = request.representation === 'markdown' ? 'text/markdown' : 'text/plain';
  return truncateFetchContent(request, finalUrl, finalContent, contentType, title);
}

function extractResultArray(body: unknown): readonly unknown[] | undefined {
  if (Array.isArray(body)) return body;
  if (!isRecord(body)) return undefined;
  if (Array.isArray(body['results'])) return body['results'];
  if (isRecord(body['data']) && Array.isArray(body['data']['results'])) return body['data']['results'];
  if (Array.isArray(body['data'])) return body['data'];
  return undefined;
}

function findMatchingItem(items: readonly unknown[], sourceUrl: string): Record<string, unknown> | undefined {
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

function joinTextArray(value: unknown): string {
  return Array.isArray(value) ? value.map(normalizedText).filter(Boolean).join(' … ') : '';
}
