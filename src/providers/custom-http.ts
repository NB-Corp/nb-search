import { isIP } from 'node:net';
import type { ProviderInstanceConfig } from '../config-schema.ts';
import {
  CONTROL_CHAR_PATTERN,
  FORBIDDEN_PATH_SEGMENTS,
  TEMPLATE_TOKEN_PATTERN,
  assertOperationUrlParts,
  customHttpAuthSchema,
  customHttpFetchOperationSchema,
  customHttpFetchResponseSchema,
  customHttpOptionsSchema,
  customHttpSearchOperationSchema,
  customHttpSearchResponseSchema,
  getCustomHttpOptionsJsonSchema,
  parsePathSegments,
  splitNormalizedPathTemplate,
  splitUrlOriginAndRemainder,
  type CustomHttpAuthConfig,
  type CustomHttpFetchOperationConfig,
  type CustomHttpOptions,
  type CustomHttpOptionsInput,
  type CustomHttpSearchOperationConfig,
  type PathSegment,
} from '../custom-http-schema.ts';
import { directFetchIoForEnvironment } from '../direct-proxy.ts';
import { NbSearchError } from '../errors.ts';
import { extractHtml } from '../fetch-content.ts';
import { htmlToText } from '../fetch-security.ts';
import type { ProviderFactoryContext, ProviderPorts, ProviderRegistration } from '../provider-registry.ts';
import {
  FetchJsonTransport,
  ResponseLimitError,
  type AuthInjection,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
} from '../transport.ts';
import type {
  FetchProvider,
  FetchProviderRequest,
  FetchProviderResult,
  Freshness,
  JsonValue,
  ProviderResult,
  ProviderSearchRequest,
  QueryProvider,
  SearchProvider,
} from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  GuardedFetchErrorCode,
  guardedFetch,
  isGuardedFetchError,
  isSafeIpAddress,
  type GuardedFetchOptions,
} from '../vendor/guarded-fetch/index.ts';
import {
  SEARCH_RESPONSE_MAX_BYTES,
  assertFetchStatus,
  assertSearchStatus,
  headerValue,
  isRecord,
  malformedFetchResponse,
  malformedSearchResponse,
  markdownToPlainText,
  normalizedText,
  parseMediaType,
  resolveEndpointPath,
  resolveRootEndpoint,
  truncateFetchContent,
  validateEndpointBaseUrl,
  wrapFetchProviderError,
  wrapProviderError,
} from './http-adapter.ts';

export {
  customHttpAuthSchema,
  customHttpFetchOperationSchema,
  customHttpFetchResponseSchema,
  customHttpOptionsSchema,
  customHttpSearchOperationSchema,
  customHttpSearchResponseSchema,
  getCustomHttpOptionsJsonSchema,
  parsePathSegments,
  type CustomHttpAuthConfig,
  type CustomHttpFetchOperationConfig,
  type CustomHttpOptions,
  type CustomHttpOptionsInput,
  type CustomHttpSearchOperationConfig,
};

const DEFAULT_GUARDED_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const OMIT_VALUE = Symbol('custom-http.omit');

export type CustomHttpReadinessIssue =
  | 'CREDENTIAL_NOT_CONFIGURED'
  | 'ENDPOINT_NOT_CONFIGURED'
  | 'LANE_NOT_CONFIGURED';

export interface CustomHttpOperationReadiness {
  configured: boolean;
  endpoint_configured: boolean;
  ready: boolean;
  issues: readonly CustomHttpReadinessIssue[];
}

export interface CustomHttpReadiness {
  credential_requirement: 'required' | 'none';
  credential_configured: boolean;
  endpoint_configured: boolean;
  ready: boolean;
  issues: readonly CustomHttpReadinessIssue[];
  operations: {
    search: CustomHttpOperationReadiness;
    fetch: CustomHttpOperationReadiness;
  };
}

export function parseCustomHttpOptions(options: unknown): CustomHttpOptions {
  const parsed = customHttpOptionsSchema.safeParse(options);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new NbSearchError('CONFIGURATION_ERROR', `Invalid custom-http options: ${summary}.`);
  }
  const data = parsed.data;
  return {
    auth: data.auth ?? { mode: 'none' },
    headers: data.headers ?? {},
    allow_private_network: data.allow_private_network ?? false,
    follow_redirects: data.follow_redirects ?? false,
    ...(data.search === undefined ? {} : { search: data.search }),
    ...(data.fetch === undefined ? {} : { fetch: data.fetch }),
  };
}

export function shouldUseGuardedTransport(instance: Pick<ProviderInstanceConfig, 'options'>): boolean {
  return instance.options['allow_private_network'] !== true;
}

export function customHttpReadiness(
  instance: Pick<ProviderInstanceConfig, 'base_url' | 'search_base_url' | 'fetch_base_url' | 'options'>,
  hasCredential: boolean,
): CustomHttpReadiness {
  const parsed = customHttpOptionsSchema.safeParse(instance.options);
  if (!parsed.success) {
    const unavailableOp: CustomHttpOperationReadiness = {
      configured: false,
      endpoint_configured: false,
      ready: false,
      issues: ['LANE_NOT_CONFIGURED'],
    };
    return {
      credential_requirement: 'none',
      credential_configured: hasCredential,
      endpoint_configured: instance.base_url !== undefined || instance.search_base_url !== undefined || instance.fetch_base_url !== undefined,
      ready: false,
      issues: ['LANE_NOT_CONFIGURED'],
      operations: { search: unavailableOp, fetch: unavailableOp },
    };
  }

  const options = parsed.data;
  const authMode = options.auth?.mode ?? 'none';
  const credentialRequirement = authMode === 'none' ? 'none' : 'required';

  const evaluateOp = (
    op: { url?: string } | undefined,
    opBaseUrl: string | undefined,
  ): CustomHttpOperationReadiness => {
    if (op === undefined) {
      return { configured: false, endpoint_configured: false, ready: false, issues: ['LANE_NOT_CONFIGURED'] };
    }
    const endpointConfigured = op.url !== undefined || opBaseUrl !== undefined || instance.base_url !== undefined;
    const issues: CustomHttpReadinessIssue[] = [];
    if (credentialRequirement === 'required' && !hasCredential) issues.push('CREDENTIAL_NOT_CONFIGURED');
    if (!endpointConfigured) issues.push('ENDPOINT_NOT_CONFIGURED');
    return {
      configured: true,
      endpoint_configured: endpointConfigured,
      ready: issues.length === 0,
      issues,
    };
  };

  const search = evaluateOp(options.search, instance.search_base_url);
  const fetch = evaluateOp(options.fetch, instance.fetch_base_url);
  const endpointConfigured =
    search.endpoint_configured
    || fetch.endpoint_configured
    || instance.base_url !== undefined
    || instance.search_base_url !== undefined
    || instance.fetch_base_url !== undefined;

  const instanceIssues: CustomHttpReadinessIssue[] = [];
  if (credentialRequirement === 'required' && !hasCredential) {
    instanceIssues.push('CREDENTIAL_NOT_CONFIGURED');
  }
  if (!search.configured && !fetch.configured) {
    instanceIssues.push('LANE_NOT_CONFIGURED');
  } else if (!search.endpoint_configured && !fetch.endpoint_configured) {
    instanceIssues.push('ENDPOINT_NOT_CONFIGURED');
  }

  return {
    credential_requirement: credentialRequirement,
    credential_configured: hasCredential,
    endpoint_configured: endpointConfigured,
    ready: (search.ready || fetch.ready) && !(credentialRequirement === 'required' && !hasCredential),
    issues: instanceIssues,
    operations: { search, fetch },
  };
}

export interface GuardedHttpTransportOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: GuardedFetchOptions['fetch'];
  dispatcher?: GuardedFetchOptions['dispatcher'];
  timeoutMs?: number;
  maxRedirects?: number;
}

export interface GuardedSendOverrides {
  maxRedirects?: number;
  timeoutMs?: number;
}

export class GuardedHttpTransport implements HttpTransport {
  constructor(private readonly options: GuardedHttpTransportOptions = {}) {}

  send<T = unknown>(request: HttpRequest): Promise<HttpResponse<T>> {
    return this.sendWithOverrides<T>(request);
  }

  async sendWithOverrides<T = unknown>(
    request: HttpRequest,
    overrides: GuardedSendOverrides = {},
  ): Promise<HttpResponse<T>> {
    const directIo = this.options.dispatcher === undefined && this.options.fetch === undefined
      ? directFetchIoForEnvironment(this.options.env ?? process.env)
      : {};
    const ownedDispatcher = directIo.createDispatcher?.();
    const effectiveMaxRedirects = overrides.maxRedirects ?? request.max_redirects ?? this.options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const followRedirects = request.redirect === 'follow' && effectiveMaxRedirects > 0;
    try {
      let response: Response;
      try {
        response = await guardedFetch(request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.method === 'GET' || request.body === undefined
            ? {}
            : { body: typeof request.body === 'string' ? request.body : JSON.stringify(request.body) }),
          signal: request.signal,
          timeoutMs: overrides.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_GUARDED_TIMEOUT_MS,
          followRedirects,
          maxRedirects: followRedirects ? effectiveMaxRedirects : 0,
          sanitizeHeaders: true,
          ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
          ...(ownedDispatcher !== undefined
            ? { dispatcher: ownedDispatcher }
            : this.options.dispatcher !== undefined
              ? { dispatcher: this.options.dispatcher }
              : {}),
          ...(directIo.allowSyntheticDnsAddress === undefined
            ? {}
            : { allowSyntheticDnsAddress: directIo.allowSyntheticDnsAddress }),
        });
      } catch (error) {
        if (request.signal.aborted) throw error;
        if (isGuardedFetchError(error)) {
          throw mapGuardedFetchError(error);
        }
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Provider connection failed.', true, 'custom-http', { cause: error });
      }

      if (!followRedirects && response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Provider redirect was rejected.', false, 'custom-http', {
          data: { status: response.status, reason: 'redirect_rejected' },
        });
      }

      const headers = Object.fromEntries(response.headers.entries());
      const text = await readBoundedText(response, request.max_response_bytes, request.signal);
      if (request.response_type === 'text') return { status: response.status, body: text as T, headers };
      if (text.length === 0) return { status: response.status, body: {} as T, headers };
      try {
        return { status: response.status, body: JSON.parse(text) as T, headers };
      } catch (error) {
        if (response.status < 200 || response.status >= 300) return { status: response.status, body: {} as T, headers };
        throw new NbSearchError('PROVIDER_UNAVAILABLE', `Provider returned invalid JSON (HTTP ${String(response.status)}).`, true, 'custom-http', { cause: error });
      }
    } finally {
      await ownedDispatcher?.destroy().catch(() => undefined);
    }
  }
}

export function createGuardedHttpTransport(options: GuardedHttpTransportOptions = {}): HttpTransport {
  return new GuardedHttpTransport(options);
}

export function extractPath(
  root: unknown,
  selector: string | readonly string[],
  predicate: (value: unknown) => boolean = defaultPathValuePredicate,
): unknown {
  const candidates = typeof selector === 'string' ? [selector] : selector;
  for (const path of candidates) {
    const value = resolveSinglePath(root, parsePathSegments(path));
    if (predicate(value)) return value;
  }
  return undefined;
}

function defaultPathValuePredicate(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

function resolveSinglePath(root: unknown, segments: readonly PathSegment[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (segment.kind === 'index') {
      if (!Array.isArray(current) || segment.index < 0 || segment.index >= current.length || !Object.hasOwn(current, segment.index)) {
        return undefined;
      }
      current = current[segment.index];
    } else {
      if (FORBIDDEN_PATH_SEGMENTS.has(segment.key)) return undefined;
      if (typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, segment.key)) return undefined;
      current = (current as Record<string, unknown>)[segment.key];
    }
  }
  return current;
}

export interface CustomHttpSearchProviderOptions {
  options: CustomHttpOptions;
  baseUrl?: string;
  apiKey?: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  guardedTransport?: HttpTransport;
  clock?: () => Date;
}

export class CustomHttpSearchProvider implements SearchProvider {
  readonly name = 'custom-http' as const;
  readonly redactions: readonly string[];
  private readonly operation: CustomHttpSearchOperationConfig;
  private readonly transport: HttpTransport;

  constructor(private readonly config: CustomHttpSearchProviderOptions) {
    if (config.options.search === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http search operation is not configured.');
    }
    this.operation = config.options.search;
    if (this.operation.url === undefined && config.baseUrl === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http search endpoint is not configured.');
    }
    if (config.options.auth.mode !== 'none' && config.apiKey === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http search credential is not configured.');
    }
    this.transport = selectEffectiveTransport(config.transport, config.options.allow_private_network, config.guardedTransport);
    const allKeys = config.apiKeys ?? (config.apiKey === undefined ? [] : [config.apiKey]);
    this.redactions = buildRedactions(config.options.auth, allKeys, [config.baseUrl, this.operation.url]);
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const freshnessValue = request.freshness === undefined
        ? undefined
        : (this.operation.freshness_map?.[request.freshness] ?? request.freshness);
      const vars: TemplateVariables = {
        query: request.query,
        limit: request.limit,
        freshness: freshnessValue,
      };
      const built = buildOperationHttpRequest({
        operation: this.operation,
        baseUrl: this.config.baseUrl,
        globalHeaders: this.config.options.headers,
        auth: this.config.options.auth,
        apiKey: this.config.apiKey,
        followRedirects: this.config.options.follow_redirects,
        allowPrivateNetwork: this.config.options.allow_private_network,
        vars,
        responseType: 'json',
        maxResponseBytes: SEARCH_RESPONSE_MAX_BYTES,
        signal: request.signal,
      });

      const response = await this.transport.send<unknown>(built);
      assertNoDisallowedRedirect(response.status, this.config.options.follow_redirects);
      assertSearchStatus(response.status, this.name, response.headers, this.config.clock, response.body);
      return parseSearchResults(response.body, this.operation.response, request.limit);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export interface CustomHttpFetchProviderOptions {
  options: CustomHttpOptions;
  baseUrl?: string;
  apiKey?: string;
  apiKeys?: readonly string[];
  transport: HttpTransport;
  guardedTransport?: HttpTransport;
  clock?: () => Date;
}

export class CustomHttpFetchProvider implements FetchProvider {
  readonly name = 'custom-http' as const;
  readonly redactions: readonly string[];
  private readonly operation: CustomHttpFetchOperationConfig;
  private readonly transport: HttpTransport;
  private readonly allKeys: readonly string[];

  constructor(private readonly config: CustomHttpFetchProviderOptions) {
    if (config.options.fetch === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http fetch operation is not configured.');
    }
    this.operation = config.options.fetch;
    if (this.operation.url === undefined && config.baseUrl === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http fetch endpoint is not configured.');
    }
    if (config.options.auth.mode !== 'none' && config.apiKey === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http fetch credential is not configured.');
    }
    this.transport = selectEffectiveTransport(config.transport, config.options.allow_private_network, config.guardedTransport);
    this.allKeys = config.apiKeys ?? (config.apiKey === undefined ? [] : [config.apiKey]);
    this.redactions = buildRedactions(config.options.auth, this.allKeys, [config.baseUrl, this.operation.url]);
  }

  async fetch(request: FetchProviderRequest): Promise<FetchProviderResult> {
    if (request.source.kind !== 'url') {
      throw new NbSearchError('FETCH_PIPELINE_UNSUPPORTED', 'The custom-http fetch pipeline accepts URL input only.');
    }
    try {
      const sourceUrl = request.source.url;
      const responseFormat = this.operation.response_format ?? 'json';
      const allowRedirectsForRequest = this.config.options.follow_redirects && request.max_redirects > 0;
      const vars: TemplateVariables = {
        url: sourceUrl,
        representation: request.representation,
      };
      const built: HttpRequest = {
        ...buildOperationHttpRequest({
          operation: this.operation,
          baseUrl: this.config.baseUrl,
          globalHeaders: this.config.options.headers,
          auth: this.config.options.auth,
          apiKey: this.config.apiKey,
          followRedirects: allowRedirectsForRequest,
          allowPrivateNetwork: this.config.options.allow_private_network,
          vars,
          responseType: responseFormat,
          maxResponseBytes: request.max_response_bytes,
          signal: request.signal,
        }),
        ...(allowRedirectsForRequest ? { max_redirects: request.max_redirects } : {}),
      };

      const response = this.transport instanceof GuardedHttpTransport
        ? await this.transport.sendWithOverrides<unknown>(built, {
            maxRedirects: request.max_redirects,
            ...(request.timeout_ms === undefined ? {} : { timeoutMs: request.timeout_ms }),
          })
        : await this.transport.send<unknown>(built);
      assertNoDisallowedRedirect(response.status, allowRedirectsForRequest);
      assertFetchStatus(response.status, this.name, response.headers, this.config.clock, response.body);
      return await parseFetchResult({
        body: response.body,
        responseHeaders: response.headers,
        responseFormat,
        responseMapping: this.operation.response,
        request,
        sourceUrl,
        requestUrl: built.url,
        auth: this.config.options.auth,
        apiKeys: this.allKeys,
      });
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapFetchProviderError(error, this.name, this.redactions);
    }
  }
}

export const customHttpRegistration: ProviderRegistration = {
  descriptor: {
    provider_id: 'custom-http',
    adapter_version: '1',
    query_operations: [
      {
        operation_id: 'search',
        output: { channel: 'results', schema_id: 'nb-search.results@1' },
        built_in_async: false,
      },
    ],
    fetch_operations: [
      {
        operation_id: 'fetch',
        schema_id: 'nb-search.fetch@1',
        input_kinds: ['url'],
        media_types: ['text/html', 'text/plain', 'text/markdown'],
        representations: ['markdown', 'text'],
        execution_modes: ['sync'],
        egress: 'url',
        stages: [
          { id: 'custom-http.acquire', role: 'acquire' },
          { id: 'content.extract', role: 'extract' },
        ],
      },
    ],
    activation: { credential: 'none', endpoint: 'optional' },
    option_keys: ['auth', 'headers', 'allow_private_network', 'follow_redirects', 'search', 'fetch'],
  },
  validate(_instanceId: string, instance: ProviderInstanceConfig): void {
    for (const candidate of [instance.base_url, instance.search_base_url, instance.fetch_base_url]) {
      if (candidate !== undefined) validateEndpointBaseUrl(candidate, 'custom-http base URL');
    }
    parseCustomHttpOptions(instance.options);
  },
  create(context: ProviderFactoryContext): ProviderPorts {
    const parsed = parseCustomHttpOptions(context.instance.options);
    const hasCredential = context.credential !== undefined;
    const readiness = customHttpReadiness(context.instance, hasCredential);
    if (readiness.credential_requirement === 'required' && !hasCredential) {
      return { query: {}, fetch: {} };
    }

    const query: Record<string, QueryProvider> = {};
    const fetch: Record<string, FetchProvider> = {};

    if (readiness.operations.search.ready && parsed.search !== undefined) {
      const searchProvider = new CustomHttpSearchProvider({
        options: parsed,
        baseUrl: context.instance.search_base_url ?? context.instance.base_url,
        ...(context.credential === undefined ? {} : {
          apiKey: context.credential.value,
          ...(context.credential.values === undefined ? {} : { apiKeys: context.credential.values }),
        }),
        transport: context.transports.http,
        clock: context.clock,
      });
      query['search'] = {
        name: searchProvider.name,
        redactions: searchProvider.redactions,
        async execute(request) {
          const results = await searchProvider.search({
            query: request.query,
            limit: request.limit,
            ...(request.freshness === undefined ? {} : { freshness: request.freshness }),
            request_time_utc: request.request_time_utc,
            signal: request.signal,
          });
          return { channel: 'results', value: { results } };
        },
      };
    }

    if (readiness.operations.fetch.ready && parsed.fetch !== undefined) {
      fetch['fetch'] = new CustomHttpFetchProvider({
        options: parsed,
        baseUrl: context.instance.fetch_base_url ?? context.instance.base_url,
        ...(context.credential === undefined ? {} : {
          apiKey: context.credential.value,
          ...(context.credential.values === undefined ? {} : { apiKeys: context.credential.values }),
        }),
        transport: context.transports.http,
        clock: context.clock,
      });
    }

    return { query, fetch };
  },
};

function selectEffectiveTransport(
  transport: HttpTransport,
  allowPrivateNetwork: boolean,
  guardedTransport?: HttpTransport,
): HttpTransport {
  if (allowPrivateNetwork) return transport;
  if (guardedTransport !== undefined) return guardedTransport;
  if (transport instanceof FetchJsonTransport) return createGuardedHttpTransport();
  return transport;
}

interface TemplateVariables {
  query?: string;
  limit?: number;
  freshness?: string;
  url?: string;
  representation?: string;
}

function buildOperationHttpRequest(params: {
  operation: {
    method: 'GET' | 'POST' | 'PUT';
    url?: string;
    path?: string;
    headers?: Readonly<Record<string, string>>;
    query?: Readonly<Record<string, string | number | boolean>>;
    body?: unknown;
  };
  baseUrl: string | undefined;
  globalHeaders: Readonly<Record<string, string>>;
  auth: CustomHttpAuthConfig;
  apiKey: string | undefined;
  followRedirects: boolean;
  allowPrivateNetwork: boolean;
  vars: TemplateVariables;
  responseType: 'json' | 'text';
  maxResponseBytes: number;
  signal: AbortSignal;
}): HttpRequest {
  const targetUrl = resolveOperationUrl(params.operation, params.baseUrl, params.vars);
  if (params.operation.query !== undefined) {
    for (const [key, rawValue] of Object.entries(params.operation.query)) {
      if (typeof rawValue === 'number' || typeof rawValue === 'boolean') {
        targetUrl.searchParams.set(key, String(rawValue));
        continue;
      }
      if (rawValue === '{{freshness}}' && params.vars.freshness === undefined) {
        continue;
      }
      targetUrl.searchParams.set(key, interpolateString(rawValue, params.vars));
    }
  }

  const headers: Record<string, string> = {
    Accept: params.responseType === 'json' ? 'application/json' : 'text/plain, text/markdown, text/html',
  };
  mergeHeadersCaseInsensitive(headers, params.globalHeaders, params.vars);
  if (params.operation.headers !== undefined) {
    mergeHeadersCaseInsensitive(headers, params.operation.headers, params.vars);
  }

  let authInjection: AuthInjection | undefined;
  if (params.auth.mode !== 'none') {
    if (params.apiKey === undefined) {
      throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http credential is not configured.', false, 'custom-http');
    }
    if (params.auth.mode === 'bearer') {
      setHeaderCaseInsensitive(headers, 'Authorization', `Bearer ${params.apiKey}`);
      authInjection = { kind: 'header', name: 'Authorization', prefix: 'Bearer ' };
    } else if (params.auth.mode === 'header') {
      const prefix = params.auth.header_prefix ?? '';
      setHeaderCaseInsensitive(headers, params.auth.header_name, `${prefix}${params.apiKey}`);
      authInjection = {
        kind: 'header',
        name: params.auth.header_name,
        ...(params.auth.header_prefix === undefined ? {} : { prefix: params.auth.header_prefix }),
      };
    } else if (params.auth.mode === 'query') {
      targetUrl.searchParams.set(params.auth.query_param, params.apiKey);
      authInjection = { kind: 'query', param: params.auth.query_param };
    }
  }

  if (!params.allowPrivateNetwork) {
    assertUrlNotLiteralPrivate(targetUrl);
  }

  let body: unknown;
  if (params.operation.body !== undefined) {
    const interpolated = interpolateJsonValue(params.operation.body as JsonValue, params.vars);
    if (interpolated !== OMIT_VALUE) {
      // Transports send string bodies raw without JSON.stringify, so serialize JSON string roots once.
      body = typeof interpolated === 'string' ? JSON.stringify(interpolated) : interpolated;
      if (headerValue(headers, 'content-type') === undefined) {
        headers['Content-Type'] = 'application/json';
      }
    }
  }

  return {
    url: targetUrl.toString(),
    method: params.operation.method,
    headers,
    ...(body === undefined ? {} : { body }),
    response_type: params.responseType,
    max_response_bytes: params.maxResponseBytes,
    redirect: params.followRedirects ? 'follow' : 'manual',
    ...(authInjection === undefined ? {} : { auth_injection: authInjection }),
    signal: params.signal,
  };
}

function resolveOperationUrl(
  operation: { url?: string; path?: string },
  baseUrl: string | undefined,
  vars: TemplateVariables,
): URL {
  if (operation.url !== undefined) {
    return interpolateFullUrl(operation.url, vars);
  }
  if (baseUrl === undefined) {
    throw new NbSearchError('LANE_NOT_CONFIGURED', 'custom-http endpoint is not configured.', false, 'custom-http');
  }
  if (operation.path === undefined || operation.path === '/') {
    return new URL(resolveRootEndpoint(baseUrl));
  }
  if (!operation.path.includes('{{')) {
    return new URL(resolveEndpointPath(baseUrl, operation.path));
  }
  const interpolatedPath = interpolatePathTemplate(operation.path, vars);
  const parsedBase = validateEndpointBaseUrl(baseUrl, 'custom-http base URL');
  const basePath = parsedBase.pathname.replace(/\/+$/, '');
  parsedBase.pathname = `${basePath}${interpolatedPath}`;
  return parsedBase;
}

function decodeQueryComponent(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Operation URL contains invalid percent-encoding in query parameters.', false, 'custom-http');
  }
}

function interpolateFullUrl(template: string, vars: TemplateVariables): URL {
  if (!template.includes('{{')) {
    const parsed = new URL(template);
    assertOperationUrlParts(parsed);
    return parsed;
  }
  const split = splitUrlOriginAndRemainder(template);
  if (split === undefined || split.rawScheme.includes('{{') || split.rawAuthority.includes('{{')) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Template tokens are not allowed in URL protocol or host.', false, 'custom-http');
  }
  const probe = new URL(template.replace(TEMPLATE_TOKEN_PATTERN, 'placeholder'));
  assertOperationUrlParts(probe);
  const originPrefix = `${probe.protocol}//${probe.host}`;
  const queryStart = split.remainder.indexOf('?');
  const rawPath = queryStart === -1 ? split.remainder : split.remainder.slice(0, queryStart);
  const rawSearch = queryStart === -1 ? '' : split.remainder.slice(queryStart + 1);

  const resolvedPath = rawPath === '' || rawPath === '/' || !rawPath.includes('{{')
    ? rawPath
    : interpolatePathTemplate(rawPath, vars);
  const result = new URL(`${originPrefix}${resolvedPath}`);
  if (rawSearch !== '') {
    for (const pair of rawSearch.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      const rawVal = eq === -1 ? '' : pair.slice(eq + 1);
      const key = decodeQueryComponent(rawKey);
      if (rawVal === '{{freshness}}' && vars.freshness === undefined) continue;
      const value = rawVal.includes('{{')
        ? interpolateDecodedQueryValue(rawVal, vars)
        : decodeQueryComponent(rawVal);
      result.searchParams.append(key, value);
    }
  }
  return result;
}

function interpolatePathTemplate(pathTemplate: string, vars: TemplateVariables): string {
  if (!pathTemplate.startsWith('/') || pathTemplate.startsWith('//')) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Operation path must start with a single "/".', false, 'custom-http');
  }
  const { segments: rawSegments, trailingSlash } = splitNormalizedPathTemplate(pathTemplate);
  const encodedSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    if (rawSegment === '') {
      throw new NbSearchError('INVALID_INPUT', 'Interpolated path must not contain empty segments.', false, 'custom-http');
    }
    const substituted = rawSegment.replace(TEMPLATE_TOKEN_PATTERN, (_match, rawName: string) => {
      const value = resolveTemplateToken(rawName, vars);
      if (value === undefined) {
        throw new NbSearchError('INVALID_INPUT', `Template token "{{${rawName}}}" is not available for path interpolation.`, false, 'custom-http');
      }
      const str = String(value);
      if (CONTROL_CHAR_PATTERN.test(str)) {
        throw new NbSearchError('INVALID_INPUT', 'Path parameter contains forbidden control characters.', false, 'custom-http');
      }
      return encodeURIComponent(str);
    });
    assertSafePathSegment(substituted);
    encodedSegments.push(substituted);
  }
  if (encodedSegments.length === 0) return '/';
  return `/${encodedSegments.join('/')}${trailingSlash ? '/' : ''}`;
}

function assertSafePathSegment(segment: string): void {
  if (segment === '' || segment === '.' || segment === '..') {
    throw new NbSearchError('INVALID_INPUT', 'Interpolated path segment must not be empty, ".", or "..".', false, 'custom-http');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new NbSearchError('INVALID_INPUT', 'Interpolated path segment has invalid percent-encoding.', false, 'custom-http');
  }
  if (decoded === '' || decoded === '.' || decoded === '..' || CONTROL_CHAR_PATTERN.test(decoded)) {
    throw new NbSearchError('INVALID_INPUT', 'Interpolated path segment is invalid.', false, 'custom-http');
  }
  if (decoded.split(/[\\/]/).some((part) => part === '.' || part === '..')) {
    throw new NbSearchError('INVALID_INPUT', 'Interpolated path segment must not contain path traversal components.', false, 'custom-http');
  }
}

function interpolateDecodedQueryValue(rawTemplate: string, vars: TemplateVariables): string {
  TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_TOKEN_PATTERN.exec(rawTemplate)) !== null) {
    if (match.index > lastIndex) {
      result += decodeQueryComponent(rawTemplate.slice(lastIndex, match.index));
    }
    const rawName = match[1] ?? '';
    const value = resolveTemplateToken(rawName, vars);
    if (value === undefined) {
      throw new NbSearchError('INVALID_INPUT', `Optional template token "{{${rawName}}}" is not available for compound string interpolation.`, false, 'custom-http');
    }
    result += String(value);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < rawTemplate.length) {
    result += decodeQueryComponent(rawTemplate.slice(lastIndex));
  }
  return result;
}

function interpolateString(template: string, vars: TemplateVariables): string {
  return template.replace(TEMPLATE_TOKEN_PATTERN, (_match, rawName: string) => {
    const value = resolveTemplateToken(rawName, vars);
    if (value === undefined) {
      throw new NbSearchError('INVALID_INPUT', `Optional template token "{{${rawName}}}" is not available for compound string interpolation.`, false, 'custom-http');
    }
    return String(value);
  });
}

function interpolateJsonValue(node: JsonValue, vars: TemplateVariables): JsonValue | typeof OMIT_VALUE {
  if (node === null || typeof node === 'boolean' || typeof node === 'number') {
    return node;
  }
  if (typeof node === 'string') {
    if (node === '{{limit}}' && vars.limit !== undefined) {
      return vars.limit;
    }
    if (node === '{{freshness}}') {
      return vars.freshness === undefined ? OMIT_VALUE : vars.freshness;
    }
    return interpolateString(node, vars);
  }
  if (Array.isArray(node)) {
    const out: JsonValue[] = [];
    for (const item of node) {
      const resolved = interpolateJsonValue(item, vars);
      if (resolved !== OMIT_VALUE) out.push(resolved);
    }
    return out;
  }
  const out: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(node)) {
    const resolved = interpolateJsonValue(item, vars);
    if (resolved !== OMIT_VALUE) out[key] = resolved;
  }
  return out;
}

function resolveTemplateToken(name: string, vars: TemplateVariables): string | number | undefined {
  switch (name) {
    case 'query': return vars.query;
    case 'limit': return vars.limit;
    case 'freshness': return vars.freshness;
    case 'url': return vars.url;
    case 'representation': return vars.representation;
    default:
      throw new NbSearchError('CONFIGURATION_ERROR', `Unknown template token "{{${name}}}".`, false, 'custom-http');
  }
}

function parseSearchResults(
  body: unknown,
  mapping: CustomHttpSearchOperationConfig['response'],
  limit: number,
): ProviderResult[] {
  const rows = mapping.results_path === undefined || mapping.results_path === '$'
    ? body
    : resolveSinglePath(body, parsePathSegments(mapping.results_path));
  if (!Array.isArray(rows)) {
    throw malformedSearchResponse('custom-http');
  }
  const results: ProviderResult[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rawUrl = extractStringPath(row, mapping.url_path);
    if (rawUrl === undefined) continue;
    const resolvedUrl = resolveResultUrl(rawUrl, mapping.url_prefix);
    if (resolvedUrl === undefined) continue;
    const title = mapping.title_path === undefined ? '' : normalizedText(extractStringPath(row, mapping.title_path));
    const primarySnippet = mapping.snippet_path === undefined ? '' : normalizedText(extractStringPath(row, mapping.snippet_path));
    const fallbackSnippet = primarySnippet === '' && mapping.content_path !== undefined
      ? normalizedText(extractStringPath(row, mapping.content_path))
      : '';
    const snippet = primarySnippet || fallbackSnippet;
    const publishedAt = mapping.published_at_path === undefined ? '' : normalizedText(extractStringPath(row, mapping.published_at_path));
    const siteName = mapping.site_name_path === undefined ? '' : normalizedText(extractStringPath(row, mapping.site_name_path));

    results.push({
      title,
      url: resolvedUrl,
      ...(snippet === '' ? {} : { snippet }),
      ...(publishedAt === '' ? {} : { published_at: publishedAt }),
      ...(siteName === '' ? {} : { site_name: siteName }),
    });
    if (results.length >= limit) break;
  }
  return results;
}

function resolveResultUrl(rawUrl: string, urlPrefix: string | undefined): string | undefined {
  const trimmed = rawUrl.trim();
  if (trimmed === '') return undefined;
  let candidate = trimmed;
  if (!/^https?:\/\//i.test(trimmed)) {
    if (urlPrefix === undefined) return undefined;
    if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return undefined;
    try {
      if (trimmed.startsWith('/')) {
        const prefixUrl = validateEndpointBaseUrl(urlPrefix, 'search.response.url_prefix');
        const basePath = prefixUrl.pathname.replace(/\/+$/, '');
        candidate = `${prefixUrl.origin}${basePath}${trimmed}`;
      } else {
        const normalizedPrefix = urlPrefix.endsWith('/') ? urlPrefix : `${urlPrefix}/`;
        candidate = new URL(trimmed, normalizedPrefix).toString();
      }
    } catch {
      return undefined;
    }
  }
  if (normalizeUrl(candidate) === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (!isPublicHostnameOrIp(parsed.hostname)) return undefined;
  return candidate;
}

async function parseFetchResult(params: {
  body: unknown;
  responseHeaders: Readonly<Record<string, string>> | undefined;
  responseFormat: 'json' | 'text';
  responseMapping: CustomHttpFetchOperationConfig['response'];
  request: FetchProviderRequest;
  sourceUrl: string;
  requestUrl: string;
  auth: CustomHttpAuthConfig;
  apiKeys: readonly string[];
}): Promise<FetchProviderResult> {
  const { body, responseHeaders, responseFormat, responseMapping, request, sourceUrl, requestUrl, auth, apiKeys } = params;
  let rawContent: string;
  let title = '';
  let extractedFinalUrl: string | undefined;
  let extractedContentType: string | undefined;

  if (responseFormat === 'json') {
    if (responseMapping?.error_path !== undefined) {
      const errorSignal = extractPath(body, responseMapping.error_path, isNonEmptyErrorSignal);
      if (errorSignal !== undefined) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'custom-http upstream reported an error response.', false, 'custom-http');
      }
    }
    if (responseMapping?.content_path === undefined) {
      throw malformedFetchResponse('custom-http');
    }
    const content = extractStringPath(body, responseMapping.content_path);
    if (content === undefined) {
      throw malformedFetchResponse('custom-http');
    }
    rawContent = content;
    if (responseMapping.title_path !== undefined) {
      title = normalizedText(extractStringPath(body, responseMapping.title_path));
    }
    if (responseMapping.final_url_path !== undefined) {
      extractedFinalUrl = extractStringPath(body, responseMapping.final_url_path);
    }
    if (responseMapping.content_type_path !== undefined) {
      extractedContentType = extractStringPath(body, responseMapping.content_type_path);
    }
  } else {
    if (typeof body !== 'string') {
      throw malformedFetchResponse('custom-http');
    }
    rawContent = body;
  }

  const finalUrl = selectSafeFinalUrl(extractedFinalUrl, sourceUrl, requestUrl, auth, apiKeys);
  const declaredMediaType = parseMediaType(extractedContentType ?? (responseFormat === 'text' ? headerValue(responseHeaders, 'content-type') : undefined));
  const isHtml =
    declaredMediaType === 'text/html'
    || declaredMediaType === 'application/xhtml+xml'
    || (declaredMediaType === undefined && looksLikeHtmlDocument(rawContent));
  const isMarkdown =
    declaredMediaType === 'text/markdown'
    || declaredMediaType === 'text/x-markdown'
    || (!isHtml && responseFormat === 'json' && declaredMediaType === undefined);

  let convertedContent = rawContent;
  let outputMediaType: string;

  if (isHtml) {
    if (request.representation === 'markdown') {
      const extracted = await extractHtml(rawContent, finalUrl, 'markdown', request.blocked_markers);
      convertedContent = extracted.content;
      if (title === '' && extracted.title !== undefined) title = extracted.title;
      outputMediaType = 'text/markdown';
    } else {
      const converted = htmlToText(rawContent);
      convertedContent = converted.content;
      if (title === '' && converted.title !== undefined) title = converted.title;
      outputMediaType = 'text/plain';
    }
  } else if (isMarkdown && request.representation === 'text') {
    convertedContent = markdownToPlainText(rawContent);
    outputMediaType = 'text/plain';
  } else {
    convertedContent = rawContent.replace(/\r\n?/g, '\n');
    outputMediaType = declaredMediaType ?? (request.representation === 'markdown' ? 'text/markdown' : 'text/plain');
  }

  return truncateFetchContent(request, finalUrl, convertedContent, outputMediaType, title);
}

function selectSafeFinalUrl(
  candidate: string | undefined,
  sourceUrl: string,
  requestUrl: string,
  auth: CustomHttpAuthConfig,
  apiKeys: readonly string[],
): string {
  if (candidate === undefined) return sourceUrl;
  const trimmed = candidate.trim();
  if (trimmed === '' || normalizeUrl(trimmed) === undefined) return sourceUrl;
  let parsedCandidate: URL;
  try {
    parsedCandidate = new URL(trimmed);
  } catch {
    return sourceUrl;
  }
  if (auth.mode === 'query' && parsedCandidate.searchParams.has(auth.query_param)) {
    return sourceUrl;
  }
  try {
    const parsedRequest = new URL(requestUrl);
    if (parsedCandidate.origin === parsedRequest.origin && parsedCandidate.pathname === parsedRequest.pathname && auth.mode !== 'none') {
      return sourceUrl;
    }
  } catch {
    // Ignore unparseable request URL.
  }
  for (const key of apiKeys) {
    if (key !== '' && (trimmed.includes(key) || trimmed.includes(encodeURIComponent(key)))) {
      return sourceUrl;
    }
  }
  return trimmed;
}

function looksLikeHtmlDocument(value: string): boolean {
  const head = value.trimStart().slice(0, 512);
  return /^<!doctype\s+html\b/i.test(head) || /^<(html|head|body|article|main|section|div|p|h1)\b/i.test(head);
}

function extractStringPath(root: unknown, selector: string | readonly string[]): string | undefined {
  const value = extractPath(root, selector, (item) => typeof item === 'string' && item.trim() !== '');
  return typeof value === 'string' ? value : undefined;
}

function isNonEmptyErrorSignal(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function assertNoDisallowedRedirect(status: number, followRedirects: boolean): void {
  if (!followRedirects && status >= 300 && status < 400) {
    throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Provider redirect was rejected.', false, 'custom-http', {
      data: { status, reason: 'redirect_rejected' },
    });
  }
}

function assertUrlNotLiteralPrivate(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NbSearchError('FETCH_BLOCKED', 'Only HTTP(S) endpoints are allowed for custom-http.', false, 'custom-http');
  }
  if (!isPublicHostnameOrIp(url.hostname)) {
    throw new NbSearchError('FETCH_BLOCKED', 'Private or loopback custom-http endpoints require allow_private_network=true.', false, 'custom-http', {
      data: { reason: 'hostname_unsafe' },
    });
  }
}

function isPublicHostnameOrIp(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return false;
  }
  if (isIP(host) !== 0) {
    return isSafeIpAddress(host);
  }
  return true;
}

function mergeHeadersCaseInsensitive(
  target: Record<string, string>,
  source: Readonly<Record<string, string>>,
  vars: TemplateVariables,
): void {
  for (const [name, rawValue] of Object.entries(source)) {
    const value = rawValue.includes('{{') ? interpolateString(rawValue, vars) : rawValue;
    if (CONTROL_CHAR_PATTERN.test(value)) {
      throw new NbSearchError('INVALID_INPUT', `Interpolated header "${name}" contains control characters.`, false, 'custom-http');
    }
    setHeaderCaseInsensitive(target, name, value);
  }
}

function setHeaderCaseInsensitive(target: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lower) {
      delete target[existing];
    }
  }
  target[name] = value;
}

function buildRedactions(
  auth: CustomHttpAuthConfig,
  apiKeys: readonly string[],
  urls: readonly (string | undefined)[],
): readonly string[] {
  const set = new Set<string>();
  for (const apiKey of apiKeys) {
    if (apiKey === '') continue;
    set.add(apiKey);
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== '') set.add(encoded);
    if (auth.mode === 'bearer') {
      set.add(`Bearer ${apiKey}`);
    } else if (auth.mode === 'header') {
      set.add(`${auth.header_prefix ?? ''}${apiKey}`);
    } else if (auth.mode === 'query') {
      set.add(`${auth.query_param}=${apiKey}`);
      set.add(`${auth.query_param}=${encoded}`);
    }
  }
  for (const url of urls) {
    if (url !== undefined && url !== '') set.add(url);
  }
  return [...set];
}

function mapGuardedFetchError(error: { code: string; message: string }): NbSearchError {
  switch (error.code) {
    case GuardedFetchErrorCode.HOSTNAME_UNSAFE:
    case GuardedFetchErrorCode.REDIRECT_TO_UNSAFE_HOST:
    case GuardedFetchErrorCode.PROTOCOL_NOT_ALLOWED:
    case GuardedFetchErrorCode.HOST_NOT_ALLOWED:
    case GuardedFetchErrorCode.INVALID_URL:
      return new NbSearchError('FETCH_BLOCKED', 'custom-http target or redirect address is not public HTTP(S).', false, 'custom-http', {
        cause: error,
        data: { reason: error.code },
      });
    case GuardedFetchErrorCode.TOO_MANY_REDIRECTS:
    case GuardedFetchErrorCode.REDIRECT_INVALID:
      return new NbSearchError('PROVIDER_UNAVAILABLE', 'custom-http redirect was rejected or exceeded the redirect limit.', false, 'custom-http', {
        cause: error,
        data: { reason: error.code },
      });
    case GuardedFetchErrorCode.TIMEOUT:
      return new NbSearchError('DEADLINE_EXCEEDED', 'custom-http request timed out.', true, 'custom-http', {
        cause: error,
      });
    default:
      return new NbSearchError('PROVIDER_UNAVAILABLE', 'custom-http connection failed.', true, 'custom-http', {
        cause: error,
      });
  }
}

async function readBoundedText(
  response: Response,
  maximum: number | undefined,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  if (maximum !== undefined) {
    const declared = response.headers.get('content-length');
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > maximum) {
        await response.body?.cancel().catch(() => undefined);
        throw new ResponseLimitError(maximum);
      }
    }
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (maximum !== undefined && size > maximum) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseLimitError(maximum);
      }
      chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export type CustomHttpFreshnessKey = Freshness;
