import type { ProviderAuthMode } from './config-schema.ts';
import { NbSearchError } from './errors.ts';
import { DirectFetchProvider, type DirectFetchIo } from './fetch-security.ts';
import { FIRECRAWL_ORIGIN, JINA_READER_ORIGIN } from './provider-origins.ts';
import {
  assertFetchStatus,
  buildAuthHeaders,
  fetchHttpError,
  isRecord,
  malformedFetchResponse,
  resolveEndpointPath,
  stringValue,
  truncateFetchContent,
  validateEndpointBaseUrl,
  wrapFetchProviderError,
} from './providers/http-adapter.ts';
import type { HttpRequest, HttpTransport } from './transport.ts';
import type { FetchProvider, FetchProviderRequest, FetchProviderResult, FetchWarning, ProviderName } from './types.ts';

const WAYBACK_AVAILABLE_ENDPOINT = 'https://archive.org/wayback/available';

export interface RemoteFetchProviderOptions { apiKey?: string; transport: HttpTransport; baseUrl?: string; authMode?: ProviderAuthMode }

export class JinaReaderFetchProvider implements FetchProvider {
  readonly name = 'jina-reader' as const;
  readonly redactions: readonly string[];
  private readonly baseUrl: string;
  private readonly allowAnonymousFallback: boolean;
  constructor(private readonly options: RemoteFetchProviderOptions & { fallbackTransport?: HttpTransport; allowAnonymousFallback?: boolean }) {
    this.baseUrl = options.baseUrl ?? JINA_READER_ORIGIN;
    const base = validateEndpointBaseUrl(this.baseUrl);
    this.allowAnonymousFallback = options.allowAnonymousFallback ?? (base.origin === JINA_READER_ORIGIN && /^\/+$/u.test(base.pathname));
    this.redactions = options.apiKey === undefined ? [this.baseUrl] : [options.apiKey, encodeURIComponent(options.apiKey), `Bearer ${options.apiKey}`, this.baseUrl];
  }
  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    try {
      const source = fetchUrl(request);
      const anonymous: HttpRequest = {
        url: `${this.baseUrl.replace(/\/+$/, '')}/${source}`, method: 'GET',
        headers: { Accept: 'text/plain' }, response_type: 'text', max_response_bytes: request.max_response_bytes, signal: request.signal,
      };
      const { apiKey, transport, fallbackTransport = transport } = this.options;
      const send = async (via: HttpTransport, input: HttpRequest) => {
        const response = await via.send<string>(input);
        assertFetchStatus(response.status, this.name, response.headers, undefined, response.body);
        if (typeof response.body !== 'string') throw malformedFetchResponse(this.name);
        return truncateFetchContent(request, source, response.body, response.headers?.['content-type'] ?? 'text/plain');
      };
      if (apiKey === undefined) return await send(transport, anonymous);
      try {
        return await send(transport, { ...anonymous, headers: { ...anonymous.headers, Authorization: `Bearer ${apiKey}` }, redirect: 'manual' });
      } catch (error) {
        if (!this.allowAnonymousFallback || !isJinaAuthFailure(error)) throw error;
        request.signal.throwIfAborted();
        return await send(fallbackTransport, anonymous);
      }
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export class TavilyExtractFetchProvider implements FetchProvider {
  readonly name = 'tavily' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;
  constructor(private readonly options: RemoteFetchProviderOptions & { apiKey: string }) {
    this.endpoint = options.baseUrl === undefined ? 'https://api.tavily.com/extract' : resolveEndpointPath(options.baseUrl, '/extract');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = [...new Set([...this.auth.redactions, this.endpoint])];
  }
  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint, method: 'POST', headers: { ...this.auth.headers, 'Content-Type': 'application/json' },
        body: { urls: [fetchUrl(request)], format: request.representation, extract_depth: 'basic' }, response_type: 'json', max_response_bytes: request.max_response_bytes, redirect: 'manual', auth_injection: this.auth.auth_injection, signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, undefined, response.body);
      if (!isRecord(response.body) || !Array.isArray(response.body['results'])) throw malformedFetchResponse(this.name);
      const item = response.body['results'].find(isRecord);
      if (item === undefined) { const failures = Array.isArray(response.body['failed_results']) ? response.body['failed_results'].length : 0; if (failures > 0) throw businessFailure(this.name, { failed_results: failures }); throw malformedFetchResponse(this.name); }
      const rawContent = item['raw_content'];
      if (typeof rawContent !== 'string') throw malformedFetchResponse(this.name);
      return truncateFetchContent(request, stringValue(item['url']) || fetchUrl(request), rawContent, request.representation === 'markdown' ? 'text/markdown' : 'text/plain', stringValue(item['title']));
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export function resolveExaContentsUrl(baseUrl?: string): string { return resolveEndpointPath(baseUrl ?? 'https://api.exa.ai', '/contents'); }

export class ExaContentsFetchProvider implements FetchProvider {
  readonly name = 'exa' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;
  constructor(private readonly options: RemoteFetchProviderOptions & { apiKey: string }) {
    this.endpoint = resolveExaContentsUrl(options.baseUrl);
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'x-api-key' }, options.authMode);
    this.redactions = [...new Set([...this.auth.redactions, this.endpoint])];
  }
  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint, method: 'POST', headers: { 'Content-Type': 'application/json', ...this.auth.headers },
        body: { urls: [fetchUrl(request)], text: { maxCharacters: request.max_content_chars } }, response_type: 'json', max_response_bytes: request.max_response_bytes, redirect: 'manual', auth_injection: this.auth.auth_injection, signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, undefined, response.body);
      if (!isRecord(response.body)) throw malformedFetchResponse(this.name);
      const failure = exaFailure(response.body['statuses']); if (failure !== undefined) { if (failure.http_status !== undefined) throw fetchHttpError(failure.http_status, this.name); throw businessFailure(this.name); }
      const results = Array.isArray(response.body['results']) ? response.body['results'] : [];
      const item = results.find(isRecord); if (item === undefined) throw malformedFetchResponse(this.name);
      return truncateFetchContent(request, stringValue(item['url']) || fetchUrl(request), stringValue(item['text']), 'text/plain', stringValue(item['title']));
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export class FirecrawlScrapeFetchProvider implements FetchProvider {
  readonly name = 'firecrawl' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;
  constructor(private readonly options: RemoteFetchProviderOptions & { apiKey: string }) {
    this.endpoint = resolveEndpointPath(options.baseUrl ?? FIRECRAWL_ORIGIN, '/v2/scrape');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = [...new Set([...this.auth.redactions, this.endpoint])];
  }
  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint, method: 'POST', headers: { ...this.auth.headers, 'Content-Type': 'application/json' },
        body: { url: fetchUrl(request), formats: ['markdown'] }, response_type: 'json', max_response_bytes: request.max_response_bytes, redirect: 'manual', auth_injection: this.auth.auth_injection, signal: request.signal,
      });
      assertFetchStatus(response.status, this.name, response.headers, undefined, response.body);
      if (!isRecord(response.body) || response.body['success'] !== true || !isRecord(response.body['data'])) throw businessFailure(this.name);
      const data = response.body['data']; const metadata = isRecord(data['metadata']) ? data['metadata'] : {};
      return truncateFetchContent(request, stringValue(metadata['sourceURL']) || stringValue(metadata['url']) || fetchUrl(request), stringValue(data['markdown']), 'text/markdown', stringValue(metadata['title']));
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export class WaybackFetchProvider implements FetchProvider {
  readonly name = 'wayback' as const;
  readonly redactions = [WAYBACK_AVAILABLE_ENDPOINT];
  private readonly snapshotProvider: DirectFetchProvider;
  constructor(private readonly options: Pick<RemoteFetchProviderOptions, 'transport'> & { directIo?: DirectFetchIo }) { this.snapshotProvider = new DirectFetchProvider(options.directIo, this.name); }
  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    try {
      const sourceUrl = fetchUrl(request);
      const lookup = new URL(WAYBACK_AVAILABLE_ENDPOINT); lookup.searchParams.set('url', sourceUrl);
      const available = await this.options.transport.send<unknown>({ url: lookup.toString(), method: 'GET', headers: { Accept: 'application/json' }, response_type: 'json', max_response_bytes: request.max_response_bytes, signal: request.signal });
      assertFetchStatus(available.status, this.name, available.headers, undefined, available.body);
      if (!isRecord(available.body)) throw malformedFetchResponse(this.name);
      const snapshots = isRecord(available.body['archived_snapshots']) ? available.body['archived_snapshots'] : undefined;
      const closest = snapshots !== undefined && isRecord(snapshots['closest']) ? snapshots['closest'] : undefined;
      const status = closest?.['status']; const snapshotUrl = closest?.['url']; const timestamp = stringValue(closest?.['timestamp']);
      if ((status !== '200' && status !== 200) || typeof snapshotUrl !== 'string' || snapshotUrl === '') throw fetchHttpError(404, this.name, { reason: 'snapshot_not_found' });
      if (timestamp === '') throw malformedFetchResponse(this.name);
      const snapshot = await this.snapshotProvider.fetch({ ...request, source: { kind: 'url', url: snapshotUrl } });
      const archivedAt = archiveTimestamp(timestamp);
      const warning: FetchWarning = { code: 'WAYBACK_SNAPSHOT', message: 'The document was retrieved from an archived snapshot.', data: { snapshot_timestamp: timestamp, ...(archivedAt === undefined ? {} : { archived_at: archivedAt }) } };
      return { ...snapshot, url: sourceUrl, warnings: [warning, ...snapshot.warnings] };
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

function fetchUrl(request: FetchProviderRequest): string { if (request.source.kind !== 'url') throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The remote fetch pipeline accepts URL input only.'); return request.source.url; }
function isJinaAuthFailure(error: unknown): boolean {
  if (!(error instanceof NbSearchError)) return false;
  const status = error.data?.['status'];
  return error.code === 'PROVIDER_AUTH'
    || (error.code === 'PROVIDER_UNAVAILABLE' && error.data?.['reason'] === 'quota_exhausted')
    || (error.code === 'FETCH_HTTP_ERROR' && (status === 401 || status === 402 || status === 403));
}
function businessFailure(provider: ProviderName, data?: Readonly<Record<string, unknown>>): NbSearchError { return new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} did not return usable fetch content.`, false, provider, data === undefined ? undefined : { data }); }
function exaFailure(value: unknown): { http_status?: number } | undefined { if (!Array.isArray(value)) return undefined; for (const item of value) { if (!isRecord(item) || item['status'] !== 'error') continue; const error = isRecord(item['error']) ? item['error'] : {}; const status = error['httpStatusCode']; return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { http_status: status } : {}; } return undefined; }
function archiveTimestamp(value: string): string | undefined { const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value); return match === null ? undefined : `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`; }
