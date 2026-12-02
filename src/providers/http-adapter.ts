import { MIMEType } from 'node:util';
import type { ProviderAuthMode, ProviderInstanceConfig } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { redactText } from '../redaction.ts';
import { ResponseLimitError, type AuthInjection } from '../transport.ts';
import type { FetchProviderRequest, FetchProviderResult, FetchWarning, ProviderName } from '../types.ts';

export const SEARCH_RESPONSE_MAX_BYTES = 1_048_576;

export type UpstreamClassificationKind =
  | 'ok'
  | 'auth_invalid'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'transient_server'
  | 'pass_through';

export interface UpstreamClassification {
  kind: UpstreamClassificationKind;
  retryAfterMs?: number;
  reason?: string;
}

export interface BuiltAuthHeaders {
  headers: Record<string, string>;
  auth_injection: AuthInjection;
  redactions: string[];
}

const SAFE_ERROR_DATA_KEYS = new Set([
  'status',
  'reason',
  'code',
  'max_response_bytes',
  'max_source_bytes',
  'max_content_chars',
  'max_redirects',
  'max_characters',
  'max_words',
  'characters',
  'words',
  'failed_results',
  'unresponsive_engines',
  'rule',
  'min_content_chars',
  'content_chars',
  'routing',
  'retryable',
  'lane',
  'target_host',
  'repo',
  'metadata_api',
  'api_id',
  'remaining',
  'task_status',
]);

export function parseMediaType(raw: string | undefined, fallback?: string): string | undefined {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '') return fallback;
  try {
    return new MIMEType(trimmed).essence;
  } catch {
    return fallback;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function normalizedText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return value;
}

export function validateEndpointBaseUrl(raw: string, label = 'Provider base URL'): URL {
  if (raw.length < 1 || raw.length > 2048 || raw !== raw.trim()) {
    throw new NbSearchError('CONFIGURATION_ERROR', `${label} must be an HTTP(S) URL.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new NbSearchError('CONFIGURATION_ERROR', `${label} must be an HTTP(S) URL.`);
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.hostname === ''
    || url.username !== ''
    || url.password !== ''
    || url.search !== ''
    || url.hash !== ''
  ) {
    throw new NbSearchError('CONFIGURATION_ERROR', `${label} must be an HTTP(S) URL without user info, query, or fragment.`);
  }
  return url;
}

export function validateEndpointPath(value: string, label = 'Provider search_path'): void {
  if (
    value.length < 2
    || value.length > 512
    || !value.startsWith('/')
    || value.startsWith('//')
    || value.endsWith('/')
    || value.includes('?')
    || value.includes('#')
    || value.includes('\\')
  ) {
    throw new NbSearchError('CONFIGURATION_ERROR', `${label} is invalid.`);
  }
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { return true; }
    return decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
  })) {
    throw new NbSearchError('CONFIGURATION_ERROR', `${label} is invalid.`);
  }
}

export function resolveEndpointPath(baseUrl: string, suffix: string): string {
  validateEndpointPath(suffix);
  const url = validateEndpointBaseUrl(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = basePath.endsWith(suffix) ? basePath : `${basePath}${suffix}`;
  return url.toString();
}

export function resolveRootEndpoint(
  baseUrl: string,
  query?: Readonly<Record<string, string | undefined>>,
  options?: { ensureTrailingSlash?: boolean },
): string {
  const url = validateEndpointBaseUrl(baseUrl);
  const hadTrailingSlash = url.pathname.endsWith('/');
  const stripped = url.pathname.replace(/\/+$/, '');
  if (stripped === '') {
    url.pathname = '/';
  } else {
    url.pathname = options?.ensureTrailingSlash === true || hadTrailingSlash ? `${stripped}/` : stripped;
  }
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

export function resolveOperationBaseUrl(
  instance: Pick<ProviderInstanceConfig, 'base_url' | 'search_base_url' | 'fetch_base_url'>,
  kind: 'search' | 'fetch',
  defaultBase: string,
): string {
  return (kind === 'search' ? instance.search_base_url : instance.fetch_base_url) ?? instance.base_url ?? defaultBase;
}

export function resolveOperationAuthMode(
  instance: Pick<ProviderInstanceConfig, 'auth_mode' | 'search_auth_mode' | 'fetch_auth_mode'>,
  kind: 'search' | 'fetch',
): ProviderAuthMode {
  return (kind === 'search' ? instance.search_auth_mode : instance.fetch_auth_mode) ?? instance.auth_mode ?? 'auto';
}

export function buildAuthHeaders(
  apiKey: string,
  nativeAuth: AuthInjection,
  authMode: ProviderAuthMode = 'auto',
): BuiltAuthHeaders {
  const effective: AuthInjection = authMode === 'bearer'
    ? { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }
    : authMode === 'x-api-key'
      ? { kind: 'header', name: 'X-API-Key' }
      : nativeAuth;
  const headers: Record<string, string> = {};
  const redactionSet = new Set<string>([apiKey]);
  const encoded = encodeURIComponent(apiKey);
  if (encoded !== '') redactionSet.add(encoded);
  if (effective.kind === 'header') {
    const value = `${effective.prefix ?? ''}${apiKey}`;
    headers[effective.name] = value;
    redactionSet.add(value);
  }
  return { headers, auth_injection: effective, redactions: [...redactionSet] };
}

export function headerValue(headers: Readonly<Record<string, string>> | undefined, name: string): string | undefined {
  if (headers === undefined) return undefined;
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const target = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === target)?.[1];
}

export function parseRetryAfterValue(value: string | undefined, clock: () => Date = () => new Date()): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - clock().getTime()) : undefined;
}

export function parseRetryAfter(headers: Readonly<Record<string, string>> | undefined, clock: () => Date = () => new Date()): number | undefined {
  return parseRetryAfterValue(headerValue(headers, 'retry-after'), clock);
}

export function parseBraveRateLimitReset(headers: Readonly<Record<string, string>> | undefined): number | undefined {
  const raw = headerValue(headers, 'x-ratelimit-reset');
  if (raw === undefined) return undefined;
  const first = raw.split(',')[0]?.trim();
  if (first === undefined || first === '') return undefined;
  const seconds = Number(first);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

export function parseEpochResetSeconds(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
  clock: () => Date = () => new Date(),
): number | undefined {
  const raw = headerValue(headers, name);
  if (raw === undefined) return undefined;
  const resetSeconds = Number(raw.trim());
  return Number.isFinite(resetSeconds) ? Math.max(0, Math.round(resetSeconds * 1000 - clock().getTime())) : undefined;
}

function upstreamBodySignalText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (!isRecord(body)) return '';
  const parts: string[] = [];
  for (const key of ['message', 'msg', 'detail', 'error', 'code']) {
    const value = body[key];
    if (typeof value === 'string') parts.push(value);
    else if (isRecord(value)) {
      for (const nestedKey of ['message', 'msg', 'detail', 'error', 'code']) {
        const nested = value[nestedKey];
        if (typeof nested === 'string') parts.push(nested);
      }
    }
  }
  return parts.join(' ');
}

export function classifyUpstreamResponse(
  providerId: string,
  status: number,
  headers?: Readonly<Record<string, string>>,
  body?: unknown,
  clock: () => Date = () => new Date(),
  requestUrl?: string,
): UpstreamClassification {
  if (status >= 200 && status < 300) return { kind: 'ok' };

  if (providerId === 'perplexity' && status === 401) {
    if (isRecord(body) && isRecord(body['error']) && (body['error']['type'] === 'insufficient_quota' || body['error']['code'] === 'insufficient_quota')) {
      return { kind: 'quota_exhausted', reason: 'insufficient_quota' };
    }
  }

  if (providerId === 'deepseek' && status === 403 && requestUrl !== undefined && /\/v1\/tools\/fetch(?:$|[?#])/i.test(requestUrl)) {
    return { kind: 'pass_through', reason: 'fetch_policy_rejected' };
  }

  if (providerId === 'github' && status === 403) {
    const signalText = upstreamBodySignalText(body);
    const rateLimited =
      headerValue(headers, 'x-ratelimit-remaining') === '0'
      || headerValue(headers, 'retry-after') !== undefined
      || /rate.?limit|abuse detection/iu.test(signalText);
    if (rateLimited) {
      const retryAfterMs = parseRetryAfter(headers, clock) ?? parseEpochResetSeconds(headers, 'x-ratelimit-reset', clock);
      return { kind: 'rate_limited', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    }
  }

  if (providerId === 'brave' && status === 429) {
    const errorCode = isRecord(body) && isRecord(body['error']) && typeof body['error']['code'] === 'string'
      ? body['error']['code']
      : undefined;
    if (errorCode === 'QUOTA_LIMITED') {
      return { kind: 'quota_exhausted', reason: 'QUOTA_LIMITED' };
    }
    const retryAfterMs = parseBraveRateLimitReset(headers) ?? parseRetryAfter(headers, clock);
    return { kind: 'rate_limited', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }

  if ((providerId === 'octen' || providerId === 'serper') && status === 403) {
    if (/insufficient|balance|credit|quota/iu.test(upstreamBodySignalText(body))) {
      return { kind: 'quota_exhausted', reason: 'insufficient_balance' };
    }
  }

  if (providerId === 'you' && status === 429) {
    if (/spend_cap_exceeded/iu.test(upstreamBodySignalText(body))) {
      return { kind: 'quota_exhausted', reason: 'spend_cap_exceeded' };
    }
  }

  if (providerId === 'valyu' && status === 403) {
    if (headerValue(headers, 'retry-after') !== undefined || /rate.?limit|too many requests/iu.test(upstreamBodySignalText(body))) {
      const retryAfterMs = parseRetryAfter(headers, clock);
      return { kind: 'rate_limited', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    }
  }

  if (status === 402 || (providerId === 'tavily' && status === 432)) {
    return { kind: 'quota_exhausted' };
  }

  if (status === 401 || status === 403) {
    return { kind: 'auth_invalid' };
  }

  if (status === 429) {
    const retryAfterMs = parseRetryAfter(headers, clock);
    return { kind: 'rate_limited', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }

  if (status >= 500 && status <= 599) {
    return { kind: 'transient_server' };
  }

  return { kind: 'pass_through' };
}

export function assertSearchStatus(
  status: number,
  provider: ProviderName,
  headers?: Readonly<Record<string, string>>,
  clock: () => Date = () => new Date(),
  body?: unknown,
): void {
  const classified = classifyUpstreamResponse(provider, status, headers, body, clock);
  if (classified.kind === 'ok') return;
  const data = { status, ...(classified.reason === undefined ? {} : { reason: classified.reason }) };
  if (classified.kind === 'auth_invalid') {
    throw new NbSearchError('PROVIDER_AUTH', `${provider} authentication failed.`, false, provider, { data });
  }
  if (classified.kind === 'rate_limited') {
    throw new NbSearchError('PROVIDER_RATE_LIMIT', `${provider} rate limit was reached.`, true, provider, {
      ...(classified.retryAfterMs === undefined ? {} : { retryAfterMs: classified.retryAfterMs }),
      data,
    });
  }
  if (classified.kind === 'quota_exhausted') {
    throw new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} quota or credit balance is exhausted (HTTP ${String(status)}).`, false, provider, { data });
  }
  const retryable = classified.kind === 'transient_server' || status === 408 || status === 425;
  throw new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} request failed (HTTP ${String(status)}).`, retryable, provider, { data });
}

export function fetchHttpError(
  status: number,
  provider: ProviderName,
  data: Readonly<Record<string, unknown>> = {},
  retryAfterMs?: number,
  retryable = status === 429 || status >= 500,
): NbSearchError {
  return new NbSearchError('FETCH_HTTP_ERROR', `${provider} fetch failed with status ${String(status)}.`, retryable, provider, {
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    data: { status, ...data },
  });
}

export function assertFetchStatus(
  status: number,
  provider: ProviderName,
  headers?: Readonly<Record<string, string>>,
  clock: () => Date = () => new Date(),
  body?: unknown,
): void {
  const classified = classifyUpstreamResponse(provider, status, headers, body, clock);
  if (classified.kind === 'ok') return;
  const retryable = classified.kind === 'rate_limited' || classified.kind === 'transient_server';
  const extra = classified.reason === undefined ? {} : { reason: classified.reason };
  throw fetchHttpError(status, provider, extra, classified.retryAfterMs, retryable);
}

export function projectSafeErrorData(
  data: Readonly<Record<string, unknown>> | undefined,
  redactions: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
  if (data === undefined) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!SAFE_ERROR_DATA_KEYS.has(key) || value === undefined) continue;
    if (typeof value === 'string') {
      projected[key] = redactText(value, redactions);
    } else if (Array.isArray(value)) {
      projected[key] = value.map((item) => typeof item === 'string' ? redactText(item, redactions) : item);
    } else {
      projected[key] = value;
    }
  }
  return Object.keys(projected).length === 0 ? undefined : projected;
}

export function wrapProviderError(
  error: unknown,
  provider: ProviderName,
  redactions: readonly string[],
): NbSearchError {
  if (error instanceof ResponseLimitError) {
    return new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} response exceeded the configured limit.`, false, provider, {
      cause: error,
      data: { max_response_bytes: error.maximum },
    });
  }
  if (error instanceof NbSearchError) {
    return new NbSearchError(error.code, redactText(error.message, redactions), error.retryable, provider, {
      cause: error,
      retryAfterMs: error.retryAfterMs,
      data: projectSafeErrorData(error.data, redactions),
    });
  }
  return new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} provider failed.`, true, provider, { cause: error });
}

export function wrapFetchProviderError(
  error: unknown,
  provider: ProviderName,
  redactions: readonly string[],
): NbSearchError {
  if (error instanceof ResponseLimitError) {
    return new NbSearchError('FETCH_BYTES_LIMIT', 'Fetch provider response exceeded the configured byte limit.', false, provider, {
      cause: error,
      data: { max_response_bytes: error.maximum },
    });
  }
  if (error instanceof NbSearchError) {
    return new NbSearchError(error.code, redactText(error.message, redactions), error.retryable, provider, {
      cause: error,
      retryAfterMs: error.retryAfterMs,
      data: projectSafeErrorData(error.data, redactions),
    });
  }
  return new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} fetch failed.`, true, provider, { cause: error });
}

export function malformedSearchResponse(provider: ProviderName, cause?: unknown): NbSearchError {
  return new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} returned malformed search content.`, false, provider, { cause });
}

export function malformedFetchResponse(provider: ProviderName, cause?: unknown): NbSearchError {
  return new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} returned malformed fetch content.`, false, provider, { cause });
}

export function truncateFetchContent(
  request: FetchProviderRequest,
  finalUrl: string,
  rawContent: string,
  contentType: string,
  rawTitle = '',
  extraWarnings: readonly FetchWarning[] = [],
): FetchProviderResult {
  const sourceUrl = request.source.kind === 'url' ? request.source.url : finalUrl;
  const byteLength = Buffer.byteLength(rawContent, 'utf8');
  const truncated = rawContent.length > request.max_content_chars;
  const content = truncated ? rawContent.slice(0, request.max_content_chars) : rawContent;
  const mediaType = parseMediaType(contentType, 'text/plain')!;
  const warnings: FetchWarning[] = [...extraWarnings];
  if (truncated) {
    warnings.push({
      code: 'FETCH_CONTENT_CHARS_LIMIT',
      message: 'The content character limit was reached.',
      data: { max_content_chars: request.max_content_chars },
    });
  }
  return {
    url: sourceUrl,
    final_url: finalUrl,
    ...(rawTitle === '' ? {} : { title: rawTitle }),
    content,
    content_type: mediaType,
    media_type: mediaType,
    representation: request.representation,
    format: 'text',
    byte_length: byteLength,
    truncated,
    warnings,
  };
}

export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '- ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
