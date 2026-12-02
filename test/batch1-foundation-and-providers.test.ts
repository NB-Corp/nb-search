import { fixtureDirectIo } from './direct-fixture.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeComposition } from '../src/app.ts';
import { loadConfiguration, validateConfigurationSemantics } from '../src/config.ts';
import type { ProviderInstanceConfig } from '../src/config-schema.ts';
import { defaultConfiguration, resolveConfiguration } from '../src/config-sources.ts';
import { NbSearchError } from '../src/errors.ts';
import { projectJson } from '../src/fetch-content.ts';
import { DirectFetchProvider } from '../src/fetch-security.ts';
import { JobStore } from '../src/job-store.ts';
import { KeyScheduler } from '../src/key-scheduler.ts';
import { resolveProviderOperation } from '../src/provider-operation.ts';
import { BraveLlmContextProvider, BraveSearchProvider } from '../src/providers/brave.ts';
import { Context7DocsProvider } from '../src/providers/context7.ts';
import { GitHubRepositoriesProvider } from '../src/providers/github.ts';
import {
  classifyUpstreamResponse,
  parseMediaType,
  projectSafeErrorData,
  resolveEndpointPath,
  resolveRootEndpoint,
} from '../src/providers/http-adapter.ts';
import { KeenableFetchProvider, KeenableSearchProvider } from '../src/providers/keenable.ts';
import { ParallelExtractFetchProvider, ParallelSearchProvider } from '../src/providers/parallel.ts';
import { TinyFishFetchProvider, TinyFishSearchProvider } from '../src/providers/tinyfish.ts';
import { ZhipuSearchProvider } from '../src/providers/zhipu.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../src/transport.ts';
import type { FetchProviderRequest } from '../src/types.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function tempRoot(prefix: string): Promise<string> { const dir = await mkdtemp(join(tmpdir(), prefix)); roots.push(dir); return dir; }

const clock = () => new Date('2026-06-15T12:00:00.000Z');
const signal = new AbortController().signal;

class SequenceTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  constructor(private readonly responses: Array<HttpResponse | Error>) {}
  async send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error('Missing mock response.');
    return next as HttpResponse<T>;
  }
}

function fetchReq(url = 'https://example.com/article', representation: 'markdown' | 'text' = 'markdown', maxChars = 1000): FetchProviderRequest {
  return {
    source: { kind: 'url', url },
    representation,
    signal,
    max_source_bytes: 64 * 1024,
    max_response_bytes: 64 * 1024,
    max_content_chars: maxChars,
    max_redirects: 5,
    file_scopes: [],
  };
}

describe('Batch 1 foundation: URL prefix preservation, redaction, media-type & fetch hardening', () => {
  it('preserves gateway path prefixes in Context7DocsProvider (fixes /raw/84 prefix bug)', async () => {
    const transport = new SequenceTransport([
      { status: 200, body: { results: [{ id: '/zod/zod', title: 'Zod', description: 'Validation' }] } },
      { status: 200, body: { codeSnippets: [], infoSnippets: [{ content: 'Use z.object().' }] } },
    ]);
    const provider = new Context7DocsProvider({
      apiKey: 'ctx-secret',
      baseUrl: 'https://axon.littleamgroup.online/raw/84',
      transport,
      clock,
    });
    const result = await provider.execute({ query: 'zod', limit: 5, request_time_utc: clock().toISOString(), signal });
    expect(result).toMatchObject({ channel: 'typed', data: { content: 'Use z.object().' } });
    expect(new URL(transport.requests[0]!.url).pathname).toBe('/raw/84/api/v2/libs/search');
    expect(new URL(transport.requests[1]!.url).pathname).toBe('/raw/84/api/v2/context');
    expect(resolveEndpointPath('https://axon.littleamgroup.online/raw/84/', '/v1/search')).toBe('https://axon.littleamgroup.online/raw/84/v1/search');
    expect(resolveRootEndpoint('https://axon.littleamgroup.online/raw/85/', { query: 'test' })).toBe('https://axon.littleamgroup.online/raw/85/?query=test');
    expect(resolveRootEndpoint('https://axon.littleamgroup.online/raw/85', { query: 'test' })).toBe('https://axon.littleamgroup.online/raw/85?query=test');
    expect(resolveRootEndpoint('https://axon.littleamgroup.online/raw/85', { query: 'test' }, { ensureTrailingSlash: true })).toBe('https://axon.littleamgroup.online/raw/85/?query=test');
  });

  it('redacts leaked credentials in Context7, GitHub, and Zhipu error paths and whitelist-projects error data', async () => {
    const leakingTransport = (secret: string): HttpTransport => ({
      async send() {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', `Upstream rejected key=${secret} Bearer ${secret}`, false, undefined, {
          data: { status: 500, raw_body: `leaked ${secret}`, secret_url: `https://evil.test/?k=${secret}`, reason: `bad ${secret}` },
        });
      },
    });
    const ctxSecret = 'ctx7_top_secret_999';
    const ghSecret = 'ghp_top_secret_888';
    const zpSecret = 'zp_top_secret_777';

    for (const [secret, run] of [
      [ctxSecret, () => new Context7DocsProvider({ apiKey: ctxSecret, transport: leakingTransport(ctxSecret) }).execute({ query: 'q', limit: 3, request_time_utc: clock().toISOString(), signal })],
      [ghSecret, () => new GitHubRepositoriesProvider({ token: ghSecret, transport: leakingTransport(ghSecret) }).search({ query: 'q', limit: 3, signal })],
      [zpSecret, () => new ZhipuSearchProvider({ apiKey: zpSecret, transport: leakingTransport(zpSecret) }).search({ query: 'q', limit: 3, signal })],
    ] as const) {
      let caught: NbSearchError | undefined;
      try { await run(); } catch (err) { caught = err as NbSearchError; }
      expect(caught).toBeInstanceOf(NbSearchError);
      const serialized = JSON.stringify(caught!.toPublic());
      expect(serialized).not.toContain(secret);
      expect(caught!.data).not.toHaveProperty('raw_body');
      expect(caught!.data).not.toHaveProperty('secret_url');
      expect(caught!.data?.['status']).toBe(500);
    }

    const projected = projectSafeErrorData({ status: 403, raw_body: 'nope', reason: 'secret-token' }, ['secret-token']);
    expect(projected).toEqual({ status: 403, reason: '<redacted-secret>' });
  });

  it('parses MIME types via node:util MIMEType and rejects malformed headers as FETCH_CONTENT_TYPE_REJECTED (not INTERNAL)', async () => {
    expect(parseMediaType('TEXT/HTML; charset=UTF-8')).toBe('text/html');
    expect(parseMediaType('application/ld+json; profile="x"')).toBe('application/ld+json');
    expect(parseMediaType(undefined)).toBeUndefined();
    expect(parseMediaType('not-a-mime')).toBeUndefined();
    expect(parseMediaType('not-a-mime', 'text/plain')).toBe('text/plain');

    const malformed = new DirectFetchProvider(fixtureDirectIo({
      async lookup() { return ['93.184.216.34']; },
      async fetch() { return { status: 200, headers: { 'content-type': 'invalid-header-value' }, body: 'hello' }; },
    }));
    await expect(malformed.fetch(fetchReq())).rejects.toMatchObject({ code: 'FETCH_CONTENT_TYPE_REJECTED' });
  });

  it('detects Crawl4AI Tier-1 >15KB SPA soft-block after stripping script/style and falls back in fetch chain', async () => {
    const root = await tempRoot('nb-search-spa-softblock-');
    const hugeStyle = `<style>${'body { color: red; }\n'.repeat(1000)}</style>`;
    const softBlockHtml = `<html><head>${hugeStyle}</head><body><main><p>You've been blocked by network security.</p></main></body></html>`;
    expect(Buffer.byteLength(softBlockHtml, 'utf8')).toBeGreaterThan(15 * 1024);

    const directIo = fixtureDirectIo({
      async lookup() { return ['93.184.216.34']; },
      fetch() { return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: new TextEncoder().encode(softBlockHtml) }; },
    });
    const transport = new SequenceTransport([{ status: 200, body: '# Recovered Content', headers: { 'content-type': 'text/plain' } }]);
    const app = createRuntimeComposition({}, { cwd: root, homeDirectory: root, transport, test_only_direct_fetch_io: directIo });
    const res = await app.runtime.fetch({ url: 'https://example.com/reddit-like' });
    expect(res).toMatchObject({
      status: 'succeeded',
      documents: [{ source_lane: 'jina.reader', content: '# Recovered Content' }],
      lane_outcomes: [
        { lane: 'direct.fetch', error: { code: 'QUALITY_GATE_FAILED', data: { reason: 'spa_soft_block' } } },
        { lane: 'jina.reader', state: 'succeeded' },
      ],
    });
  });

  it('wraps non-GitHub application/json in fenced json blocks for markdown mode while preserving text mode and GitHub projection', () => {
    const genericUrl = new URL('https://api.example.com/v1/items');
    const payload = JSON.stringify({ ok: true, count: 2 });
    const md = projectJson(payload, genericUrl, false, 4096, 'markdown');
    expect(md.content).toBe('```json\n{\n  "ok": true,\n  "count": 2\n}\n```');
    const txt = projectJson(payload, genericUrl, false, 4096, 'text');
    expect(txt.content).toBe('{\n  "ok": true,\n  "count": 2\n}');

    const ghUrl = new URL('https://api.github.com/repos/foo/bar/releases/latest');
    const ghMd = projectJson(JSON.stringify({ id: 1, tag_name: 'v1.0.0' }), ghUrl, false, 4096, 'markdown');
    expect(ghMd.content.startsWith('{')).toBe(true);
  });

  it('surfaces corrupted job.json in JobStore.listRecords instead of swallowing silently', async () => {
    const root = await tempRoot('nb-search-corrupt-job-');
    const store = new JobStore(root, clock);
    await store.initialize();
    const jobDir = join(root, '11111111-1111-4111-8111-111111111111');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(jobDir);
    await writeFile(join(jobDir, 'job.json'), '{corrupted-json', 'utf8');
    await expect(store.listRecords()).rejects.toMatchObject({ code: 'JOB_STORE_ERROR' });
  });
});

describe('Batch 1 KeyScheduler: upstream classifier, exhaustion, dual-host quarantine & auth_injection', () => {
  it('classifies provider-specific 403/429/402/432 responses accurately before mutating key state', () => {
    expect(classifyUpstreamResponse('github', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(clock().getTime() / 1000) + 12) }, {}, clock)).toEqual({ kind: 'rate_limited', retryAfterMs: 12_000 });
    expect(classifyUpstreamResponse('brave', 429, { 'x-ratelimit-reset': '5, 2591999' }, { error: { code: 'RATE_LIMITED' } }, clock)).toEqual({ kind: 'rate_limited', retryAfterMs: 5_000 });
    expect(classifyUpstreamResponse('brave', 429, { 'x-ratelimit-reset': '1, 2591999' }, { error: { code: 'QUOTA_LIMITED' } }, clock)).toEqual({ kind: 'quota_exhausted', reason: 'QUOTA_LIMITED' });
    expect(classifyUpstreamResponse('octen', 403, {}, { code: 403, msg: 'Insufficient balance' }, clock)).toEqual({ kind: 'quota_exhausted', reason: 'insufficient_balance' });
    expect(classifyUpstreamResponse('serper', 403, {}, { message: 'Not enough credits' }, clock)).toEqual({ kind: 'quota_exhausted', reason: 'insufficient_balance' });
    expect(classifyUpstreamResponse('you', 429, {}, { error: 'spend_cap_exceeded' }, clock)).toEqual({ kind: 'quota_exhausted', reason: 'spend_cap_exceeded' });
    expect(classifyUpstreamResponse('valyu', 403, { 'retry-after': '8' }, { message: 'Rate limit exceeded' }, clock)).toEqual({ kind: 'rate_limited', retryAfterMs: 8_000 });
    expect(classifyUpstreamResponse('parallel', 402, {}, {}, clock)).toEqual({ kind: 'quota_exhausted' });
    expect(classifyUpstreamResponse('tavily', 432, {}, {}, clock)).toEqual({ kind: 'quota_exhausted' });
  });

  it('throws PROVIDER_UNAVAILABLE (not PROVIDER_AUTH) when all keys are exhausted', async () => {
    const instance: ProviderInstanceConfig = { provider_id: 'brave', enabled: true, key_strategy: 'priority', options: {} };
    const pool = new KeyScheduler(
      'brave.default',
      instance,
      { credential_slot_id: 'brave.default', provider_id: 'brave', value: 'k1', values: ['k1'], worker_grant: { kind: 'environment', name: 'NB_SEARCH_BRAVE_API_KEY' } },
      new SequenceTransport([{ status: 429, body: { error: { code: 'QUOTA_LIMITED' } } }]),
      clock,
    );
    const req: HttpRequest = {
      url: 'https://api.search.brave.com/res/v1/web/search?q=test',
      method: 'GET',
      headers: { 'X-Subscription-Token': 'k1' },
      auth_injection: { kind: 'header', name: 'X-Subscription-Token' },
      signal,
    };
    expect((await pool.send(req)).status).toBe(429);
    await expect(pool.send(req)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', data: { reason: 'quota_exhausted' } });
  });

  it('does not mark a GitHub key invalid on 403 rate limit', async () => {
    let now = clock().getTime();
    const instance: ProviderInstanceConfig = { provider_id: 'github', enabled: true, options: {} };
    const transport = new SequenceTransport([
      { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '2' }, body: { message: 'API rate limit exceeded' } },
      { status: 200, body: { items: [] } },
    ]);
    const pool = new KeyScheduler(
      'github.default',
      instance,
      { credential_slot_id: 'github.default', provider_id: 'github', value: 'gh1', values: ['gh1'], worker_grant: { kind: 'environment', name: 'NB_SEARCH_GITHUB_TOKEN' } },
      transport,
      () => new Date(now),
    );
    const req: HttpRequest = { url: 'https://api.github.com/search/repositories?q=test', method: 'GET', headers: { Authorization: 'Bearer gh1' }, signal };
    expect((await pool.send(req)).status).toBe(403);
    await expect(pool.send(req)).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT', retryable: true });
    now += 2_000;
    expect((await pool.send(req)).status).toBe(200);
  });

  it('evaluates quarantine per request URL origin+pathname (dual-host split isolation)', async () => {
    const instance: ProviderInstanceConfig = {
      provider_id: 'tinyfish',
      enabled: true,
      search_base_url: 'https://api.search.tinyfish.ai',
      fetch_base_url: 'https://axon.littleamgroup.online/raw/86',
      options: {},
    };
    const transport = new SequenceTransport([
      { status: 401, body: {} },
      { status: 200, body: { results: [] } },
      { status: 401, body: {} },
    ]);
    const pool = new KeyScheduler(
      'tinyfish.default',
      instance,
      { credential_slot_id: 'tinyfish.default', provider_id: 'tinyfish', value: 'tf1', values: ['tf1'], worker_grant: { kind: 'environment', name: 'NB_SEARCH_TINYFISH_API_KEY' } },
      transport,
      clock,
    );
    const relayFetchReq: HttpRequest = {
      url: 'https://axon.littleamgroup.online/raw/86',
      method: 'POST',
      headers: { Authorization: 'Bearer tf1' },
      auth_injection: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
      signal,
    };
    const officialSearchReq: HttpRequest = {
      url: 'https://api.search.tinyfish.ai/?query=test',
      method: 'GET',
      headers: { 'X-API-Key': 'tf1' },
      auth_injection: { kind: 'header', name: 'X-API-Key' },
      signal,
    };
    // 401 from relay fetch must NOT quarantine key
    expect((await pool.send(relayFetchReq)).status).toBe(401);
    expect((await pool.send(officialSearchReq)).status).toBe(200);
    // 401 from official search DOES quarantine key
    expect((await pool.send(officialSearchReq)).status).toBe(401);
    await expect(pool.send(officialSearchReq)).rejects.toMatchObject({ code: 'PROVIDER_AUTH' });
  });

  it('rotates keys via auth_injection across custom headers, Bot prefix, query params, and body fields', async () => {
    const seen: string[] = [];
    const transport: HttpTransport = {
      async send<T>(req: HttpRequest) {
        const token = req.headers?.['X-Custom'] ?? req.headers?.['Authorization'] ?? new URL(req.url).searchParams.get('token') ?? String((req.body as Record<string, unknown> | undefined)?.['secret'] ?? '');
        seen.push(token);
        return { status: 200, body: {} as T };
      },
    };
    const pool = new KeyScheduler(
      'custom.default',
      { provider_id: 'custom', enabled: true, key_strategy: 'round-robin', options: {} },
      { credential_slot_id: 'custom.default', provider_id: 'custom', value: 'k1', values: ['k1', 'k2'], worker_grant: { kind: 'environment', name: 'TEST_KEY' } },
      transport,
      clock,
    );
    await pool.send({ url: 'https://api.example/a', method: 'GET', headers: { 'X-Custom': 'Key k1' }, auth_injection: { kind: 'header', name: 'X-Custom', prefix: 'Key ' }, signal });
    await pool.send({ url: 'https://api.example/b', method: 'GET', headers: { Authorization: 'Bot k1' }, auth_injection: { kind: 'header', name: 'Authorization', prefix: 'Bot ' }, signal });
    await pool.send({ url: 'https://api.example/c?token=k1', method: 'GET', auth_injection: { kind: 'query', param: 'token' }, signal });
    await pool.send({ url: 'https://api.example/d', method: 'POST', body: { secret: 'k1' }, auth_injection: { kind: 'body', field: 'secret' }, signal });
    expect(seen).toEqual(['Key k1', 'Bot k2', 'k1', 'k2']);
  });
});

describe('Batch 1 Config Schema extensions & forward-compatible tolerant mode', () => {
  it('supports split URLs, auth_mode, null clearing, endpoint-none rejection, and split provider-operation', async () => {
    const home = await tempRoot('nb-search-split-cfg-');
    const base = resolveConfiguration({ env: { NB_SEARCH_HOME: home }, cwd: home, homeDirectory: home });
    expect(base.config.provider_instances['keenable.default']?.auth_mode).toBeUndefined();

    const patched = resolveConfiguration({
      env: { NB_SEARCH_HOME: home, NB_SEARCH_TINYFISH_SEARCH_BASE_URL: 'https://axon.littleamgroup.online/raw/85', NB_SEARCH_TINYFISH_FETCH_BASE_URL: 'https://axon.littleamgroup.online/raw/86', NB_SEARCH_TINYFISH_AUTH_MODE: 'bearer' },
      cwd: home,
      homeDirectory: home,
      overrides: { provider_instances: { 'tinyfish.default': { fetch_base_url: null } } },
    });
    expect(patched.config.provider_instances['tinyfish.default']).toMatchObject({
      search_base_url: 'https://axon.littleamgroup.online/raw/85',
      auth_mode: 'bearer',
    });
    expect(patched.config.provider_instances['tinyfish.default']?.fetch_base_url).toBeUndefined();

    // Providers with activation.endpoint === 'none' reject base URLs
    expect(() => loadConfiguration({ NB_SEARCH_HOME: home }, undefined, {
      cwd: home,
      homeDirectory: home,
      config: { provider_instances: { 'github.default': { base_url: 'https://proxy.test/gh' } } },
    })).toThrow(/does not accept custom base URLs/);

    const badConfig = defaultConfiguration(home);
    (badConfig.provider_instances['duckduckgo.default'] as { search_base_url?: string }).search_base_url = 'https://proxy.test/ddg';
    expect(() => validateConfigurationSemantics(badConfig)).toThrow(/does not accept custom base URLs/);

    // resolveProviderOperation respects split search_base_url / fetch_base_url
    const exaContents = resolveProviderOperation('exa', 'contents', {
      provider_id: 'exa',
      enabled: true,
      search_base_url: 'https://search.example/v1',
      fetch_base_url: 'https://fetch.example/v2',
      options: {},
    });
    expect(exaContents.endpoints).toEqual(['https://fetch.example/v2/contents']);
    const exaSearch = resolveProviderOperation('exa', 'search', {
      provider_id: 'exa',
      enabled: true,
      search_base_url: 'https://search.example/v1',
      fetch_base_url: 'https://fetch.example/v2',
      options: {},
    });
    expect(exaSearch.endpoints).toEqual(['https://search.example/v1/search']);
  });

  it('degrades gracefully in compat: tolerant mode and via NB_SEARCH_CONFIG_COMPAT=tolerant while keeping strict mode strict', async () => {
    const home = await tempRoot('nb-search-tolerant-');
    const futurePatch = {
      future_top_level_flag: true,
      provider_instances: {
        'future.default': { provider_id: 'future-provider-v9', enabled: true, future_instance_opt: 123, options: {} },
      },
      lanes: {
        'future.search': { provider_instance_id: 'future.default', operation_id: 'search', latency: 'fast' as const, cost: 'free' as const },
        'future.fetch': { provider_instance_id: 'future.default', operation_id: 'fetch', latency: 'fast' as const, cost: 'free' as const },
      },
      defaults: {
        search_lane: 'future.search',
        search_lane_fallbacks: ['nonexistent.lane', 'keenable.search', 'duckduckgo.search'],
        fetch_chain: [{ input_kind: 'url' as const, pipelines: ['future.fetch', 'missing.pipeline'] }],
      },
      presets: {
        mixed: { lanes: ['future.search', 'duckduckgo.search'] },
        dead: { lanes: ['future.search'] },
      },
      fetch: {
        routing: {
          disabled_builtin_rules: ['future-builtin-rule'],
          rules: [
            { id: 'partial', match: { origin: 'https://example.test' }, action: { pipelines: ['future.fetch', 'direct.fetch'] } },
            { id: 'empty', match: { origin: 'https://empty.test' }, action: { pipelines: ['future.fetch'] } },
          ],
        },
      },
    };

    // Strict mode rejects unknown config fields
    expect(() => loadConfiguration({ NB_SEARCH_HOME: home }, undefined, { cwd: home, homeDirectory: home, config: futurePatch as never })).toThrow();

    // Tolerant mode via env variable succeeds with structured warnings and clean fallbacks
    const app = createRuntimeComposition({ NB_SEARCH_HOME: home, NB_SEARCH_CONFIG_COMPAT: 'tolerant' }, {
      cwd: home,
      homeDirectory: home,
      config: futurePatch as never,
    });
    expect(app.config.warnings.some((w) => w.code === 'UNKNOWN_CONFIG_FIELD')).toBe(true);
    expect(app.config.warnings.some((w) => w.code === 'UNKNOWN_PROVIDER' && w.target === 'future-provider-v9')).toBe(true);
    expect(app.config.warnings.some((w) => w.code === 'UNKNOWN_LANE' && w.target === 'future.search')).toBe(true);
    expect(app.config.warnings.some((w) => w.code === 'UNKNOWN_PIPELINE' && w.target === 'future.fetch')).toBe(true);
    expect(app.config.warnings.some((w) => w.code === 'FALLBACK_SELECTED' && w.fallback === 'keenable.search')).toBe(true);
    expect(app.config.resolved.config.defaults.search_lane).toBe('keenable.search');
    expect(app.config.resolved.config.defaults.fetch_chain).toContainEqual({ input_kind: 'url', pipelines: ['direct.fetch', 'jina.reader'] });
    expect(app.config.resolved.config.presets).toEqual({ mixed: { lanes: ['duckduckgo.search'] } });
    expect(app.config.resolved.config.fetch.routing?.rules?.map((r) => r.id)).toEqual(['partial']);
    expect(app.config.resolved.config.fetch.routing?.rules?.[0]?.action).toEqual({ pipelines: ['direct.fetch'] });

    const caps = await app.runtime.capabilities();
    expect(caps.providers.instances.find((i) => i.id === 'future.default')).toMatchObject({
      availability: 'unavailable',
      issues: expect.arrayContaining([{ code: 'PROVIDER_NOT_REGISTERED' }]),
    });
    expect(caps.search.default_lane).toBe('keenable.search');
    expect(JSON.stringify(caps)).not.toMatch(/"answer"|"deep"|"healthy"|heartbeat|retry|persistence|canonical_path|provenance/);
  });
});

describe('Batch 1 providers: Keenable, TinyFish, Parallel (v1 + extract), Brave (llm-context + 429)', () => {
  it('Keenable supports keyed search/fetch (plural urls), AxonHub relay /raw/84 + Bearer, and official public mode with X-Keenable-Title', async () => {
    // 1. Keyed AxonHub relay with Bearer auth
    const relayTransport = new SequenceTransport([
      { status: 200, body: { results: [{ title: 'Keenable Doc', url: 'https://keenable.ai/docs', snippet: 'Fast search' }] } },
      { status: 200, body: { results: [{ url: 'https://example.com/article', title: 'Article', markdown: '# Hello\n\nWorld' }] } },
    ]);
    const keyedSearch = new KeenableSearchProvider({
      apiKey: 'axon-key',
      baseUrl: 'https://axon.littleamgroup.online/raw/84',
      authMode: 'bearer',
      transport: relayTransport,
      clock,
    });
    const keyedFetch = new KeenableFetchProvider({
      apiKey: 'axon-key',
      baseUrl: 'https://axon.littleamgroup.online/raw/84',
      authMode: 'bearer',
      transport: relayTransport,
      clock,
    });
    await expect(keyedSearch.search({ query: 'nb-search', limit: 25, signal })).resolves.toEqual([
      { title: 'Keenable Doc', url: 'https://keenable.ai/docs', snippet: 'Fast search' },
    ]);
    expect(relayTransport.requests[0]).toMatchObject({
      url: 'https://axon.littleamgroup.online/raw/84/v1/search',
      method: 'POST',
      headers: { Authorization: 'Bearer axon-key', 'Content-Type': 'application/json' },
      body: { query: 'nb-search', max_results: 20, mode: 'pro' },
      redirect: 'manual',
    });
    expect(relayTransport.requests[0]!.headers).not.toHaveProperty('X-Keenable-Title');

    await expect(keyedFetch.fetch(fetchReq())).resolves.toMatchObject({
      title: 'Article',
      content: '# Hello\n\nWorld',
      media_type: 'text/markdown',
    });
    expect(relayTransport.requests[1]).toMatchObject({
      url: 'https://axon.littleamgroup.online/raw/84/v1/fetch',
      method: 'POST',
      headers: { Authorization: 'Bearer axon-key' },
      body: { urls: ['https://example.com/article'] },
      redirect: 'manual',
    });

    // 2. Keyed 401 must NOT silently fall back to /public
    const authFailTransport = new SequenceTransport([{ status: 401, body: {} }]);
    const keyedOfficial = new KeenableSearchProvider({ apiKey: 'bad-key', transport: authFailTransport });
    await expect(keyedOfficial.search({ query: 'test', limit: 5, signal })).rejects.toMatchObject({ code: 'PROVIDER_AUTH' });
    expect(authFailTransport.requests).toHaveLength(1);
    expect(authFailTransport.requests[0]!.headers).toMatchObject({ 'X-API-Key': 'bad-key' });

    // 3. Official keyless public mode uses /public and X-Keenable-Title
    const publicTransport = new SequenceTransport([
      { status: 200, body: { results: [{ title: 'Public', url: 'https://example.org', content: 'Public result' }] } },
      { status: 200, body: { results: [{ url: 'https://example.com/article', markdown: '# Public' }] } },
    ]);
    const pubSearch = new KeenableSearchProvider({ transport: publicTransport, clientTitle: 'kiki-test' });
    const pubFetch = new KeenableFetchProvider({ transport: publicTransport, clientTitle: 'kiki-test' });
    await pubSearch.search({ query: 'public', limit: 5, signal });
    await pubFetch.fetch(fetchReq());
    expect(publicTransport.requests[0]).toMatchObject({
      url: 'https://api.keenable.ai/v1/search/public',
      headers: { 'X-Keenable-Title': 'kiki-test' },
    });
    expect(publicTransport.requests[1]).toMatchObject({
      url: 'https://api.keenable.ai/v1/fetch/public',
      headers: { 'X-Keenable-Title': 'kiki-test' },
      body: { urls: ['https://example.com/article'] },
    });

    // 4. Keyless non-official relay is rejected unless allowPublicFallback=true
    expect(() => new KeenableSearchProvider({ baseUrl: 'https://axon.littleamgroup.online/raw/84', transport: publicTransport })).toThrow(/public mode requires/);
  });

  it('TinyFish supports split hosts, preserves /raw/85 & /raw/86 prefixes, slices limit, and converts HTML to plain text before truncation', async () => {
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: [
            { title: 'One', url: 'https://one.example', snippet: 'First' },
            { title: 'Two', url: 'https://two.example', snippet: 'Second' },
            { title: 'Three', url: 'https://three.example', snippet: 'Third' },
          ],
        },
      },
      {
        status: 200,
        body: {
          results: [{ url: 'https://example.com/article', format: 'html', text: '<html><head><title>TF Page</title></head><body><h1>Heading</h1><p>Alpha beta gamma</p></body></html>' }],
        },
      },
    ]);
    const search = new TinyFishSearchProvider({
      apiKey: 'tf-relay-key',
      baseUrl: 'https://axon.littleamgroup.online/raw/85',
      authMode: 'bearer',
      transport,
      clock,
    });
    const fetch = new TinyFishFetchProvider({
      apiKey: 'tf-relay-key',
      baseUrl: 'https://axon.littleamgroup.online/raw/86',
      authMode: 'bearer',
      transport,
      clock,
    });

    const rows = await search.search({ query: 'tinyfish test', limit: 2, signal });
    expect(rows).toHaveLength(2);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://axon.littleamgroup.online/raw/85/?query=tinyfish+test&purpose=web+search&location=US&language=en',
      method: 'GET',
      headers: { Authorization: 'Bearer tf-relay-key' },
      redirect: 'manual',
    });

    const doc = await fetch.fetch(fetchReq('https://example.com/article', 'text', 15));
    expect(transport.requests[1]).toMatchObject({
      url: 'https://axon.littleamgroup.online/raw/86/',
      method: 'POST',
      headers: { Authorization: 'Bearer tf-relay-key' },
      body: { urls: ['https://example.com/article'], format: 'html', links: false },
      redirect: 'manual',
    });
    expect(doc.title).toBe('TF Page');
    expect(doc.content).not.toContain('<h1>');
    expect(doc.content.length).toBe(15);
    expect(doc.truncated).toBe(true);
    expect(doc.media_type).toBe('text/plain');
  });

  it('Parallel supports split URLs, auth_mode, freshness after_date, and /v1/extract with target 403/404 mapping without quarantining key', async () => {
    const root = await tempRoot('nb-search-parallel-');
    const transport = new SequenceTransport([
      { status: 200, body: { results: [{ title: 'P1', url: 'https://p1.example', excerpts: ['Excerpt A'] }] } },
      { status: 200, body: { results: [{ url: 'https://example.com/article', title: 'Extracted', full_content: '# Parallel Content' }] } },
      { status: 200, body: { results: [], errors: [{ url: 'https://example.com/missing', error_type: 'http_error', http_status_code: 404 }] } },
      { status: 200, body: { results: [{ url: 'https://example.com/ok', title: 'OK', full_content: 'Still works!' }] } },
    ]);
    const app = createRuntimeComposition(
      {
        NB_SEARCH_HOME: root,
        NB_SEARCH_PARALLEL_API_KEY: 'par-key',
        NB_SEARCH_PARALLEL_SEARCH_BASE_URL: 'https://relay.example/par-search',
        NB_SEARCH_PARALLEL_FETCH_BASE_URL: 'https://relay.example/par-fetch',
        NB_SEARCH_PARALLEL_AUTH_MODE: 'bearer',
      },
      { cwd: root, homeDirectory: root, transport, now: clock },
    );

    const searchRes = await app.runtime.search({ action: 'run', query: 'parallel', lane: 'parallel.search', freshness: 'pw', max_results: 5 });
    expect(searchRes).toMatchObject({ status: 'succeeded' });
    expect(transport.requests[0]).toMatchObject({
      url: 'https://relay.example/par-search/v1/search',
      headers: { Authorization: 'Bearer par-key' },
      body: {
        objective: 'parallel',
        search_queries: ['parallel'],
        mode: 'fast',
        advanced_settings: { max_results: 5, source_policy: { after_date: '2026-06-08' } },
      },
      redirect: 'manual',
    });

    const extractRes = await app.runtime.fetch({ url: 'https://example.com/article', pipeline: 'parallel.extract', max_content_chars: 5000 });
    expect(extractRes).toMatchObject({ status: 'succeeded', documents: [{ title: 'Extracted', content: '# Parallel Content' }] });
    expect(transport.requests[1]).toMatchObject({
      url: 'https://relay.example/par-fetch/v1/extract',
      headers: { Authorization: 'Bearer par-key' },
      body: { urls: ['https://example.com/article'], advanced_settings: { full_content: { max_chars_per_result: 5000 }, links: false } },
      redirect: 'manual',
    });

    // Target 404 in errors[] maps to FETCH_HTTP_ERROR and does NOT quarantine the API key
    const missing = await app.runtime.fetch({ url: 'https://example.com/missing', pipeline: 'parallel.extract' });
    expect(missing).toMatchObject({ status: 'failed', lane_outcomes: [{ error: { code: 'FETCH_HTTP_ERROR', data: { status: 404 } } }] });
    const stillOk = await app.runtime.fetch({ url: 'https://example.com/ok', pipeline: 'parallel.extract' });
    expect(stillOk).toMatchObject({ status: 'succeeded', documents: [{ content: 'Still works!' }] });
  });

  it('Brave supports auth_mode, 429 RATE_LIMITED vs QUOTA_LIMITED + X-RateLimit-Reset, and brave.llm-context', async () => {
    const rateLimited = new BraveSearchProvider({
      apiKey: 'b-key',
      authMode: 'bearer',
      transport: new SequenceTransport([
        { status: 429, headers: { 'X-RateLimit-Reset': '7, 2591999' }, body: { error: { code: 'RATE_LIMITED' } } },
      ]),
      clock,
    });
    await expect(rateLimited.search({ query: 'hello', limit: 5, signal })).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT',
      retryable: true,
      retryAfterMs: 7000,
    });

    const quotaLimited = new BraveSearchProvider({
      apiKey: 'b-key',
      transport: new SequenceTransport([
        { status: 429, headers: { 'X-RateLimit-Reset': '1, 2591999' }, body: { error: { code: 'QUOTA_LIMITED' } } },
      ]),
      clock,
    });
    await expect(quotaLimited.search({ query: 'hello', limit: 5, signal })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      data: { status: 429, reason: 'QUOTA_LIMITED' },
    });

    const llmTransport = new SequenceTransport([
      {
        status: 200,
        body: {
          grounding: {
            generic: [
              {
                url: 'https://nodejs.org/api/net.html',
                title: 'Node Net',
                snippets: ['BlockList snippet one.', 'BlockList snippet two.'],
              },
            ],
          },
          sources: {
            'https://nodejs.org/api/net.html': {
              title: 'Node Net',
              age: ['Tuesday, November 18, 2025', '2025-11-18', '1 year ago'],
            },
          },
        },
      },
    ]);
    const llm = new BraveLlmContextProvider({
      apiKey: 'b-key',
      baseUrl: 'https://relay.example/brave',
      authMode: 'x-api-key',
      transport: llmTransport,
      clock,
    });
    await expect(llm.search({ query: 'Node.js 24 BlockList', limit: 80, freshness: 'py', signal })).resolves.toEqual([
      {
        title: 'Node Net',
        url: 'https://nodejs.org/api/net.html',
        snippet: 'BlockList snippet one.\n\nBlockList snippet two.',
        published_at: '2025-11-18',
      },
    ]);
    expect(llmTransport.requests[0]).toMatchObject({
      url: 'https://relay.example/brave/res/v1/llm/context',
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-API-Key': 'b-key' },
      body: { q: 'Node.js 24 BlockList', enable_source_metadata: true, count: 50, maximum_number_of_urls: 50, freshness: 'py' },
      redirect: 'manual',
    });

    // Query boundary validation: >600 chars or >75 words
    await expect(llm.search({ query: 'a'.repeat(601), limit: 5, signal })).rejects.toMatchObject({ code: 'INVALID_INPUT', data: { max_characters: 600, max_words: 75 } });
    await expect(llm.search({ query: Array.from({ length: 76 }, () => 'w').join(' '), limit: 5, signal })).rejects.toMatchObject({ code: 'INVALID_INPUT', data: { max_characters: 600, max_words: 75 } });
  });
});
