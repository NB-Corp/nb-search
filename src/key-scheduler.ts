import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderInstanceConfig } from './config-schema.ts';
import type { SecretBinding } from './config-sources.ts';
import { NbSearchError } from './errors.ts';
import {
  BOCHA_ORIGIN,
  BRAVE_ORIGIN,
  DEEPSEEK_ORIGIN,
  FIRECRAWL_ORIGIN,
  HACKERNEWS_ORIGIN,
  JINA_READER_ORIGIN,
  KAGI_ORIGIN,
  KEENABLE_ORIGIN,
  LINKUP_ORIGIN,
  NIMBLE_ORIGIN,
  OCTEN_ORIGIN,
  PARALLEL_ORIGIN,
  PERPLEXITY_ORIGIN,
  SERPER_SCRAPE_ORIGIN,
  SERPER_SEARCH_ORIGIN,
  TINYFISH_FETCH_ORIGIN,
  TINYFISH_SEARCH_ORIGIN,
  VALYU_ORIGIN,
  WIKIPEDIA_ORIGIN,
  YOU_ORIGIN,
} from './provider-origins.ts';
import { EXA_SEARCH_URL, TAVILY_SEARCH_URL } from './providers.ts';
import { DEFAULT_CONTEXT7_BASE_URL } from './providers/context7.ts';
import { GITHUB_REPOSITORY_SEARCH_URL } from './providers/github.ts';
import { DEFAULT_GROK_RESPONSES_URL } from './providers/grok-responses.ts';
import {
  buildAuthHeaders,
  classifyUpstreamResponse,
  isRecord,
  parseRetryAfter,
  resolveEndpointPath,
  resolveOperationAuthMode,
} from './providers/http-adapter.ts';
import { DEFAULT_ZHIPU_SEARCH_URL } from './providers/zhipu.ts';
import { DEFAULT_ZHIHU_BASE_URL, ZHIHU_PATHS, ZhihuQuotaTransport, zhihuHeaders, zhihuQuotaMeters, type ZhihuOptions, type ZhihuQuotaLedger } from './providers/zhihu-quota.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from './transport.ts';

export interface KeyUsageMeter {
  id: string;
  label?: string;
  unit: 'credits' | 'requests';
  used: number | null;
  limit: number | null;
  remaining: number | null;
  reset_at?: string;
  reset_timezone?: string;
}
export interface KeyUsage {
  provider_instance_id: string;
  provider_id: string;
  key_index: number;
  state: 'ready' | 'cooldown' | 'invalid' | 'exhausted';
  cooldown_until?: string;
  usage?: { scope: 'key' | 'team'; unit: 'credits'; used: number | null; limit: number | null; remaining: number | null; checked_at: string; meters?: readonly KeyUsageMeter[] };
  usage_error?: 'unavailable' | 'invalid_response';
}
interface UsageCache { used: number | null; limit: number | null; remaining: number | null; checkedAt: number; meters?: readonly KeyUsageMeter[]; error?: 'unavailable' | 'invalid_response' }
interface KeyState { invalid: boolean; cooldownUntil: number; exhausted: boolean; cache?: UsageCache; pending?: Promise<void> }
interface OfficialEndpointRule { origin: string; pathPrefix: string; exactPath?: boolean }

const DEFAULT_TTL_MS = 600_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_RETRIES = 2;

const OFFICIAL_ENDPOINTS = new Map<string, readonly OfficialEndpointRule[]>([
  ['bocha', [{ origin: BOCHA_ORIGIN, pathPrefix: '/v1' }]],
  ['brave', [{ origin: BRAVE_ORIGIN, pathPrefix: '/res/v1' }]],
  ['context7', [{ origin: new URL(DEFAULT_CONTEXT7_BASE_URL).origin, pathPrefix: '/api/v2' }]],
  ['deepseek', [{ origin: DEEPSEEK_ORIGIN, pathPrefix: '/v1/tools' }]],
  ['exa', [{ origin: new URL(EXA_SEARCH_URL).origin, pathPrefix: '' }]],
  ['firecrawl', [{ origin: FIRECRAWL_ORIGIN, pathPrefix: '/v2' }]],
  ['github', [{ origin: new URL(GITHUB_REPOSITORY_SEARCH_URL).origin, pathPrefix: '' }]],
  ['grok', [{ origin: new URL(DEFAULT_GROK_RESPONSES_URL).origin, pathPrefix: '/v1' }]],
  ['hackernews', [{ origin: HACKERNEWS_ORIGIN, pathPrefix: '/api/v1' }]],
  ['jina-reader', [{ origin: JINA_READER_ORIGIN, pathPrefix: '' }]],
  ['kagi', [
    { origin: KAGI_ORIGIN, pathPrefix: '/api/v1' },
    { origin: KAGI_ORIGIN, pathPrefix: '/api/v0' },
  ]],
  ['keenable', [{ origin: KEENABLE_ORIGIN, pathPrefix: '/v1' }]],
  ['linkup', [{ origin: LINKUP_ORIGIN, pathPrefix: '/v1' }]],
  ['nimble', [{ origin: NIMBLE_ORIGIN, pathPrefix: '/v2' }]],
  ['octen', [
    { origin: OCTEN_ORIGIN, pathPrefix: '/search' },
    { origin: OCTEN_ORIGIN, pathPrefix: '/extract' },
  ]],
  ['parallel', [{ origin: PARALLEL_ORIGIN, pathPrefix: '/v1' }]],
  ['perplexity', [
    { origin: PERPLEXITY_ORIGIN, pathPrefix: '/search' },
    { origin: PERPLEXITY_ORIGIN, pathPrefix: '/v1/context' },
  ]],
  ['serper', [
    { origin: SERPER_SEARCH_ORIGIN, pathPrefix: '/search' },
    { origin: SERPER_SEARCH_ORIGIN, pathPrefix: '/news' },
    { origin: SERPER_SCRAPE_ORIGIN, pathPrefix: '/', exactPath: true },
  ]],
  ['tavily', [{ origin: new URL(TAVILY_SEARCH_URL).origin, pathPrefix: '' }]],
  ['tinyfish', [
    { origin: TINYFISH_SEARCH_ORIGIN, pathPrefix: '/', exactPath: true },
    { origin: TINYFISH_FETCH_ORIGIN, pathPrefix: '/', exactPath: true },
  ]],
  ['valyu', [{ origin: VALYU_ORIGIN, pathPrefix: '/v1' }]],
  ['wikipedia', [{ origin: WIKIPEDIA_ORIGIN, pathPrefix: '/w' }]],
  ['you', [{ origin: YOU_ORIGIN, pathPrefix: '/v1' }]],
  ['zhihu', [{ origin: new URL(DEFAULT_ZHIHU_BASE_URL).origin, pathPrefix: '/api/v1' }]],
  ['zhipu', [{ origin: new URL(DEFAULT_ZHIPU_SEARCH_URL).origin, pathPrefix: '/api/paas/v4' }]],
]);

/** One scheduler per provider instance; all its query and fetch ports share the same key states. */
export class KeyScheduler implements HttpTransport {
  private readonly keys: readonly string[];
  private readonly redactions: readonly string[];
  private readonly states: KeyState[];
  private cursor = 0;

  constructor(
    readonly instanceId: string,
    readonly instance: ProviderInstanceConfig,
    credential: SecretBinding,
    private readonly transport: HttpTransport,
    private readonly clock: () => Date = () => new Date(),
    zhihuLedger?: ZhihuQuotaLedger,
  ) {
    if (instance.provider_id === 'zhihu') {
      this.transport = new ZhihuQuotaTransport(transport, instance.search_base_url ?? instance.base_url, instance.options as ZhihuOptions, clock, zhihuLedger);
    }
    this.keys = credential.values ?? [credential.value];
    const configuredUrls = [instance.base_url, instance.search_base_url, instance.fetch_base_url]
      .filter((url): url is string => url !== undefined && !isOfficialEndpointUrl(instance.provider_id, url));
    const keyRedactions = this.keys.flatMap((key) => [key, `Bearer ${key}`, `Bot ${key}`, encodeURIComponent(key)]);
    this.redactions = [...new Set([...keyRedactions, ...configuredUrls])];
    this.states = this.keys.map(() => ({ invalid: false, cooldownUntil: 0, exhausted: false }));
  }

  private shouldQuarantineAuthFailure(requestUrl: string): boolean {
    const hasSplitEndpoint = this.instance.search_base_url !== undefined || this.instance.fetch_base_url !== undefined;
    if (hasSplitEndpoint && !isOfficialEndpointUrl(this.instance.provider_id, requestUrl)) return false;
    if (this.keys.length !== 1) return true;
    const officials = OFFICIAL_ENDPOINTS.get(this.instance.provider_id);
    if (officials === undefined) {
      return this.instance.base_url === undefined && !hasSplitEndpoint;
    }
    return isOfficialEndpointUrl(this.instance.provider_id, requestUrl);
  }

  async send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
    const original = this.keys[0]!;
    if (!hasCredential(request, original)) return this.transport.send<T>(request);
    const start = this.instance.key_strategy === 'priority' ? 0 : this.cursor++ % this.keys.length;
    const quarantine = this.shouldQuarantineAuthFailure(request.url);
    let lastResponse: HttpResponse<T> | undefined;
    let lastError: unknown;
    for (let offset = 0; offset < this.keys.length; offset += 1) {
      const index = (start + offset) % this.keys.length;
      const state = this.states[index]!;
      // Zhihu search meters describe free quota, not whether the selected operation can dispatch.
      if (state.invalid || state.cooldownUntil > this.clock().getTime() || (state.exhausted && state.cache?.meters === undefined && this.cacheFresh(state))) continue;
      if (state.exhausted && !this.cacheFresh(state)) state.exhausted = false;
      const keyed = withCredential(request, original, this.keys[index]!);
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
        if (request.signal.aborted) throw new NbSearchError('CANCELLED', 'The operation was cancelled.');
        try {
          const response = await this.transport.send<T>(keyed);
          lastError = undefined;
          const zhihuCode = this.instance.provider_id === 'zhihu' && isRecord(response.body) && typeof response.body['Code'] === 'number' ? response.body['Code'] : 0;
          if (zhihuCode !== 0) {
            if (zhihuCode === 20001) { state.invalid = quarantine; lastResponse = response; break; }
            if (zhihuCode === 30002) { lastResponse = response; break; }
            if (zhihuCode === 30001 || zhihuCode === 40003) { state.cooldownUntil = this.clock().getTime() + clampCooldownMs(parseRetryAfter(response.headers, this.clock)); lastResponse = response; break; }
            if (zhihuCode === 90001) { lastResponse = response; if (attempt < MAX_RETRIES) { await this.backoff(attempt, request.signal); continue; } break; }
            return response;
          }
          const classified = classifyUpstreamResponse(this.instance.provider_id, response.status, response.headers, response.body, this.clock, keyed.url);
          if (classified.kind === 'auth_invalid') { state.invalid = quarantine; lastResponse = response; break; }
          if (classified.kind === 'rate_limited') { state.cooldownUntil = this.clock().getTime() + clampCooldownMs(classified.retryAfterMs); lastResponse = response; break; }
          if (classified.kind === 'quota_exhausted') { state.exhausted = true; state.cache = { used: null, limit: null, remaining: null, checkedAt: this.clock().getTime(), error: 'unavailable' }; lastResponse = response; break; }
          if (classified.kind === 'transient_server') {
            lastResponse = response;
            if (attempt < MAX_RETRIES) { await this.backoff(attempt, request.signal); continue; }
            break;
          }
          return response;
        } catch (error) {
          if (request.signal.aborted) throw error;
          if (error instanceof NbSearchError && error.provider === 'zhihu' && !error.retryable && (error.code === 'PROVIDER_AUTH' || error.code === 'PROVIDER_RATE_LIMIT')) {
            if (error.code === 'PROVIDER_AUTH') state.invalid = quarantine;
            lastResponse = undefined;
            lastError = error;
            break;
          }
          // Only connection failures are retried; parsing, response-size and explicit non-retryable failures are not.
          if (!(error instanceof TypeError || (error instanceof NbSearchError && error.code === 'PROVIDER_UNAVAILABLE' && error.retryable))) throw error;
          lastResponse = undefined;
          lastError = error;
          if (attempt < MAX_RETRIES) { await this.backoff(attempt, request.signal); continue; }
          break;
        }
      }
    }
    if (lastResponse !== undefined) return lastResponse;
    if (lastError !== undefined) throw lastError;
    const cooldowns = this.states.map((state) => state.cooldownUntil - this.clock().getTime()).filter((ms) => ms > 0);
    if (cooldowns.length > 0) throw new NbSearchError('PROVIDER_RATE_LIMIT', 'All provider keys are cooling down.', true, undefined, { retryAfterMs: Math.min(...cooldowns) });
    if (this.states.some((state) => state.exhausted && !state.invalid)) {
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'All provider keys have exhausted their quota.', false, this.instance.provider_id, { data: { reason: 'quota_exhausted' } });
    }
    throw new NbSearchError('PROVIDER_AUTH', 'No usable provider key remains.');
  }

  private async backoff(attempt: number, signal: AbortSignal): Promise<void> { await delay(100 * 2 ** attempt, undefined, { signal }); }

  private cacheFresh(state: KeyState): boolean {
    return state.cache !== undefined
      && this.clock().getTime() - state.cache.checkedAt < (this.instance.balance_ttl_ms ?? DEFAULT_TTL_MS)
      && (this.instance.provider_id !== 'zhihu' || state.cache.meters?.every((meter) => meter.reset_at === undefined || Date.parse(meter.reset_at) > this.clock().getTime()) !== false);
  }

  get supportsUsage(): boolean { return this.instance.provider_id === 'tavily' || this.instance.provider_id === 'firecrawl' || this.instance.provider_id === 'zhihu'; }

  async usage(refresh = false, signal?: AbortSignal): Promise<KeyUsage[]> {
    if (!this.supportsUsage) return [];
    await Promise.all(this.states.map(async (state, index) => {
      if (!refresh && this.cacheFresh(state)) return;
      if (state.pending !== undefined) return state.pending;
      const pending = this.loadUsage(index, signal ?? new AbortController().signal);
      state.pending = pending;
      try { await pending; } finally { state.pending = undefined; }
    }));
    return this.states.map((state, index) => ({
      provider_instance_id: this.instanceId,
      provider_id: this.instance.provider_id,
      key_index: index + 1,
      state: state.invalid ? 'invalid' : state.cooldownUntil > this.clock().getTime() ? 'cooldown' : state.exhausted && this.cacheFresh(state) ? 'exhausted' : 'ready',
      ...(state.cooldownUntil > this.clock().getTime() ? { cooldown_until: new Date(state.cooldownUntil).toISOString() } : {}),
      ...(state.cache?.error !== undefined ? { usage_error: state.cache.error } : state.cache === undefined ? {} : {
        usage: {
          scope: (this.instance.provider_id === 'firecrawl' ? 'team' : 'key') as 'key' | 'team',
          unit: 'credits' as const,
          used: state.cache.used,
          limit: state.cache.limit,
          remaining: state.cache.remaining,
          checked_at: new Date(state.cache.checkedAt).toISOString(),
          ...(state.cache.meters === undefined ? {} : { meters: state.cache.meters }),
        },
      }),
    }));
  }

  private async loadUsage(index: number, signal: AbortSignal): Promise<void> {
    const state = this.states[index]!;
    const tavily = this.instance.provider_id === 'tavily';
    const zhihu = this.instance.provider_id === 'zhihu';
    const origin = this.instance.search_base_url ?? this.instance.base_url ?? (zhihu ? DEFAULT_ZHIHU_BASE_URL : tavily ? new URL(TAVILY_SEARCH_URL).origin : FIRECRAWL_ORIGIN);
    const url = resolveEndpointPath(origin, zhihu ? (this.instance.options['quota_path'] as string | undefined) ?? ZHIHU_PATHS.quota : tavily ? '/usage' : '/v2/team/credit-usage');
    const usageAuth = zhihu
      ? undefined
      : buildAuthHeaders(
        this.keys[index]!,
        { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
        resolveOperationAuthMode(this.instance, 'search'),
      );
    try {
      const response = await this.transport.send({
        url,
        method: 'GET',
        headers: zhihu ? zhihuHeaders(`Bearer ${this.keys[index]!}`, this.clock()) : usageAuth!.headers,
        redirect: 'manual',
        ...(usageAuth === undefined ? {} : { auth_injection: usageAuth.auth_injection }),
        response_type: 'json',
        max_response_bytes: 64_000,
        signal,
      });
      if (response.status < 200 || response.status >= 300) { state.cache = { used: null, limit: null, remaining: null, checkedAt: this.clock().getTime(), error: 'unavailable' }; return; }
      const result = zhihu ? zhihuUsage(response.body, this.clock(), this.redactions) : usageNumbers(response.body, tavily);
      state.cache = { ...result, checkedAt: this.clock().getTime(), ...(result === undefined ? { error: 'invalid_response' as const } : {}) } as UsageCache;
      // A successful refresh can restore a previously exhausted key, but cannot undo auth quarantine.
      state.exhausted = zhihu ? result?.meters?.find((meter) => meter.id === 'zhihu_search')?.remaining === 0 && result.meters.find((meter) => meter.id === 'global_search')?.remaining === 0 : result?.remaining === 0;
    } catch (error) {
      if (signal.aborted) throw error;
      state.cache = { used: null, limit: null, remaining: null, checkedAt: this.clock().getTime(), error: 'unavailable' };
    }
  }
}

function isOfficialEndpointUrl(providerId: string, candidateUrl: string): boolean {
  const rules = OFFICIAL_ENDPOINTS.get(providerId);
  if (rules === undefined) return false;
  let parsed: URL;
  try { parsed = new URL(candidateUrl); } catch { return false; }
  const normPath = parsed.pathname.replace(/\/+$/, '') || '/';
  return rules.some(({ origin, pathPrefix, exactPath }) =>
    parsed.origin === origin && (
      exactPath === true
        ? normPath === pathPrefix
        : (pathPrefix === '' || normPath === pathPrefix || normPath.startsWith(`${pathPrefix}/`))
    ),
  );
}

function clampCooldownMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_COOLDOWN_MS;
  return Math.max(1_000, Math.min(ms, 3_600_000));
}

function zhihuUsage(body: unknown, now: Date, redactions: readonly string[]): Pick<UsageCache, 'used' | 'limit' | 'remaining' | 'meters'> | undefined {
  const meters = zhihuQuotaMeters(body, now, redactions);
  const summary = meters?.find((meter) => meter.id === 'zhihu_search') ?? meters?.[0];
  return summary === undefined ? undefined : { used: summary.used, limit: summary.limit, remaining: summary.remaining, meters };
}

function usageNumbers(body: unknown, tavily: boolean): Pick<UsageCache, 'used' | 'limit' | 'remaining' | 'meters'> | undefined {
  if (!isRecord(body)) return undefined;
  if (tavily) {
    if (!isRecord(body['key']) || !validNumber(body['key']['usage']) || !(body['key']['limit'] === null || validNumber(body['key']['limit']))) return undefined;
    const used = body['key']['usage'] as number; const limit = body['key']['limit'] as number | null;
    return { used, limit, remaining: limit === null ? null : Math.max(0, limit - used) };
  }
  if (body['success'] !== true || !isRecord(body['data']) || !validNumber(body['data']['remainingCredits'])) return undefined;
  return { used: null, limit: null, remaining: body['data']['remainingCredits'] as number };
}

function validNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0; }

function hasCredential(request: HttpRequest, key: string): boolean {
  const injection = request.auth_injection;
  if (injection !== undefined) {
    if (injection.kind === 'header') {
      const target = injection.name.toLowerCase();
      const expected = `${injection.prefix ?? ''}${key}`;
      return Object.entries(request.headers ?? {}).some(([name, value]) => name.toLowerCase() === target && value === expected);
    }
    if (injection.kind === 'query') {
      try { return new URL(request.url).searchParams.get(injection.param) === key; } catch { return false; }
    }
    if (injection.kind === 'body') {
      return isRecord(request.body) && request.body[injection.field] === key;
    }
  }
  return Object.entries(request.headers ?? {}).some(([name, value]) =>
    /^(authorization|x-api-key|x-subscription-token)$/i.test(name)
    && (value === key || value === `Bearer ${key}` || value === `Bot ${key}`),
  ) || (isRecord(request.body) && request.body['api_key'] === key);
}

function withCredential(request: HttpRequest, original: string, key: string): HttpRequest {
  const injection = request.auth_injection;
  if (injection !== undefined) {
    if (injection.kind === 'header') {
      const target = injection.name.toLowerCase();
      const prefix = injection.prefix ?? '';
      const expected = `${prefix}${original}`;
      const replacement = `${prefix}${key}`;
      return {
        ...request,
        headers: Object.fromEntries(Object.entries(request.headers ?? {}).map(([name, value]) =>
          [name, name.toLowerCase() === target && value === expected ? replacement : value],
        )),
      };
    }
    if (injection.kind === 'query') {
      const url = new URL(request.url);
      if (url.searchParams.get(injection.param) === original) url.searchParams.set(injection.param, key);
      return { ...request, url: url.toString() };
    }
    if (injection.kind === 'body') {
      return isRecord(request.body) && request.body[injection.field] === original
        ? { ...request, body: { ...request.body, [injection.field]: key } }
        : request;
    }
  }
  return {
    ...request,
    headers: Object.fromEntries(Object.entries(request.headers ?? {}).map(([name, value]) => {
      if (!/^(authorization|x-api-key|x-subscription-token)$/i.test(name)) return [name, value];
      if (value === original) return [name, key];
      if (value === `Bearer ${original}`) return [name, `Bearer ${key}`];
      if (value === `Bot ${original}`) return [name, `Bot ${key}`];
      return [name, value];
    })),
    ...(isRecord(request.body) && request.body['api_key'] === original ? { body: { ...request.body, api_key: key } } : {}),
  };
}
