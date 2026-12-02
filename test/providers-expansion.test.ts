import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeComposition } from '../src/app.ts';
import { KeyScheduler } from '../src/key-scheduler.ts';
import { ProviderRegistry } from '../src/provider-registry.ts';
import {
  BochaSearchProvider,
  DEFAULT_BOCHA_BASE_URL,
  bochaRegistration,
} from '../src/providers/bocha.ts';
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  DeepSeekFetchProvider,
  DeepSeekSearchProvider,
  deepseekRegistration,
} from '../src/providers/deepseek.ts';
import {
  DEFAULT_HACKERNEWS_BASE_URL,
  HackerNewsSearchProvider,
  hackernewsRegistration,
} from '../src/providers/hackernews.ts';
import {
  DEFAULT_KAGI_BASE_URL,
  DEFAULT_KAGI_V0_BASE_URL,
  KagiExtractFetchProvider,
  KagiSearchProvider,
  kagiRegistration,
} from '../src/providers/kagi.ts';
import {
  DEFAULT_LINKUP_BASE_URL,
  LinkupFetchProvider,
  LinkupSearchProvider,
  linkupRegistration,
} from '../src/providers/linkup.ts';
import {
  DEFAULT_NIMBLE_BASE_URL,
  NimbleExtractFetchProvider,
  NimbleSearchProvider,
  nimbleRegistration,
} from '../src/providers/nimble.ts';
import {
  DEFAULT_OCTEN_BASE_URL,
  OctenExtractFetchProvider,
  OctenSearchProvider,
  octenRegistration,
} from '../src/providers/octen.ts';
import {
  DEFAULT_PERPLEXITY_BASE_URL,
  PerplexityContextFetchProvider,
  PerplexitySearchProvider,
  perplexityRegistration,
} from '../src/providers/perplexity.ts';
import {
  DEFAULT_SERPER_SCRAPE_BASE_URL,
  DEFAULT_SERPER_SEARCH_BASE_URL,
  SerperNewsProvider,
  SerperScrapeFetchProvider,
  SerperSearchProvider,
  serperRegistration,
} from '../src/providers/serper.ts';
import {
  DEFAULT_VALYU_BASE_URL,
  ValyuContentsFetchProvider,
  ValyuSearchProvider,
  valyuRegistration,
} from '../src/providers/valyu.ts';
import {
  DEFAULT_WIKIPEDIA_BASE_URL,
  WikipediaSearchProvider,
  wikipediaRegistration,
} from '../src/providers/wikipedia.ts';
import {
  DEFAULT_YOU_BASE_URL,
  YouExtractFetchProvider,
  YouSearchProvider,
  youRegistration,
} from '../src/providers/you.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../src/transport.ts';
import type { FetchProviderRequest } from '../src/types.ts';

const ALL_EXPANSION_REGISTRATIONS = [
  perplexityRegistration,
  octenRegistration,
  serperRegistration,
  nimbleRegistration,
  youRegistration,
  linkupRegistration,
  deepseekRegistration,
  valyuRegistration,
  kagiRegistration,
  bochaRegistration,
  hackernewsRegistration,
  wikipediaRegistration,
] as const;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function tempRoot(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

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

function fetchReq(
  url = 'https://example.com/article',
  representation: 'markdown' | 'text' = 'markdown',
  maxChars = 1000,
): FetchProviderRequest {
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

describe('0.6.0 Provider Expansion: Registry, Capabilities & Validation Contracts', () => {
  it('registers all 12 providers cleanly with zero forbidden words in capabilities', async () => {
    const registry = new ProviderRegistry([], ALL_EXPANSION_REGISTRATIONS);
    expect(registry.descriptors().map((d) => d.provider_id)).toEqual([
      'bocha',
      'deepseek',
      'hackernews',
      'kagi',
      'linkup',
      'nimble',
      'octen',
      'perplexity',
      'serper',
      'valyu',
      'wikipedia',
      'you',
    ]);

    const root = await tempRoot('nb-search-exp-caps-');
    const app = createRuntimeComposition({}, {
      cwd: root,
      homeDirectory: root,
      config: {
        home: root,
        jobs_root: join(root, 'jobs'),
        provider_instances: {
          'linkup.default': { provider_id: 'linkup', enabled: true, options: { depth: 'deep', mode: 'pro' } },
          'deepseek.default': { provider_id: 'deepseek', enabled: true, options: {} },
          'hackernews.default': { provider_id: 'hackernews', enabled: true, options: {} },
          'wikipedia.default': { provider_id: 'wikipedia', enabled: true, options: { language: 'en' } },
        },
        lanes: {
          'hackernews.search': { provider_instance_id: 'hackernews.default', operation_id: 'search', latency: 'fast', cost: 'free' },
          'wikipedia.search': { provider_instance_id: 'wikipedia.default', operation_id: 'search', latency: 'fast', cost: 'free' },
        },
      },
    });
    const caps = await app.runtime.capabilities();
    const serialized = JSON.stringify(caps);
    expect(serialized).not.toMatch(/"answer"|"deep"|"healthy"|heartbeat|retry|persistence|canonical_path|provenance/);
    expect(caps.search.lanes.find((l) => l.id === 'hackernews.search')?.availability).toBe('ready');
    expect(caps.search.lanes.find((l) => l.id === 'wikipedia.search')?.availability).toBe('ready');
  });

  it('validates unknown options and malformed base URLs across all 12 registrations', () => {
    for (const reg of ALL_EXPANSION_REGISTRATIONS) {
      expect(() => reg.validate?.(`${reg.descriptor.provider_id}.default`, {
        provider_id: reg.descriptor.provider_id,
        enabled: true,
        options: { totally_unknown_flag: true },
      })).toThrow(/invalid options/i);

      expect(() => reg.validate?.(`${reg.descriptor.provider_id}.default`, {
        provider_id: reg.descriptor.provider_id,
        enabled: true,
        base_url: 'ftp://invalid.example.com',
        options: {},
      })).toThrow(/HTTP\(S\)/i);

      expect(() => reg.validate?.(`${reg.descriptor.provider_id}.default`, {
        provider_id: reg.descriptor.provider_id,
        enabled: true,
        search_base_url: 'https://user:pass@relay.example.com',
        options: {},
      })).toThrow(/HTTP\(S\)/i);
    }
  });
});

describe('1. Perplexity (Search + Context)', () => {
  it('enforces UTF-8 8192-byte limit, caps max_results by search_type, maps freshness, and omits max_tokens_per_page', async () => {
    expect(DEFAULT_PERPLEXITY_BASE_URL).toBe('https://api.perplexity.ai');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: [
            { title: 'PPLX Guide', url: 'https://docs.perplexity.ai/search', snippet: 'Search API', date: '2026-04-12' },
          ],
        },
      },
      {
        status: 200,
        body: { results: [] },
      },
    ]);
    const webProvider = new PerplexitySearchProvider({ apiKey: 'pplx-secret', transport, clock });
    const rows = await webProvider.search({ query: 'perplexity search', limit: 35, freshness: 'pm', signal });
    expect(rows).toEqual([
      { title: 'PPLX Guide', url: 'https://docs.perplexity.ai/search', snippet: 'Search API', published_at: '2026-04-12' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.perplexity.ai/search',
      method: 'POST',
      headers: { Authorization: 'Bearer pplx-secret' },
      body: { query: 'perplexity search', max_results: 20, search_type: 'web', search_recency_filter: 'month' },
      redirect: 'manual',
      auth_injection: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
    });
    expect(transport.requests[0]!.body).not.toHaveProperty('max_tokens_per_page');

    const peopleProvider = new PerplexitySearchProvider({
      apiKey: 'pplx-secret',
      searchType: 'people',
      baseUrl: 'https://relay.example/pplx',
      authMode: 'x-api-key',
      transport,
      clock,
    });
    await peopleProvider.search({ query: 'researcher', limit: 80, signal });
    expect(transport.requests[1]).toMatchObject({
      url: 'https://relay.example/pplx/search',
      headers: { 'X-API-Key': 'pplx-secret' },
      body: { query: 'researcher', max_results: 50, search_type: 'people' },
      auth_injection: { kind: 'header', name: 'X-API-Key' },
    });

    // Multi-byte UTF-8 query > 8192 bytes (3000 CJK chars = 9000 UTF-8 bytes)
    await expect(webProvider.search({ query: '中'.repeat(3000), limit: 5, signal })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      retryable: false,
      data: { reason: 'query_utf8_bytes_exceeded' },
    });
  });

  it('fetches via /v1/context, converts markdown to plain text when requested, and fails on non-ok status', async () => {
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: [
            {
              url: 'https://example.com/article',
              status: { status_code: 200, type: 'ok' },
              markdown: '# Heading\n\n**Bold** [link](https://example.com)',
              metadata: { title: 'Context Title', source_url: 'https://example.com/final' },
            },
          ],
        },
      },
      {
        status: 200,
        body: {
          results: [
            {
              url: 'https://example.com/article',
              status: { status_code: 404, type: 'error' },
              markdown: 'Should never be emitted',
            },
          ],
        },
      },
      {
        status: 200,
        body: {
          results: [
            {
              url: 'https://example.com/article',
              status: { type: 'timeout' },
            },
          ],
        },
      },
      {
        status: 401,
        body: { error: { type: 'insufficient_quota', message: 'Quota exceeded' } },
      },
    ]);
    const fetcher = new PerplexityContextFetchProvider({ apiKey: 'pplx-secret', transport, clock });
    const doc = await fetcher.fetch(fetchReq('https://example.com/article', 'text', 25));
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.perplexity.ai/v1/context',
      method: 'POST',
      body: { urls: ['https://example.com/article'], formats: ['markdown'] },
      redirect: 'manual',
    });
    expect(doc).toMatchObject({
      final_url: 'https://example.com/final',
      title: 'Context Title',
      content: 'Heading\n\nBold link (https',
      media_type: 'text/plain',
      truncated: true,
    });

    await expect(fetcher.fetch(fetchReq())).rejects.toMatchObject({ code: 'FETCH_HTTP_ERROR', data: { status: 404 } });
    await expect(fetcher.fetch(fetchReq())).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: false });
    await expect(fetcher.fetch(fetchReq())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      data: { status: 401, reason: 'insufficient_quota' },
    });
  });
});

describe('2. Octen (Search + Extract)', () => {
  it('sends dynamic defaults, validates code===0, handles 403 insufficient balance, and extracts with status===success', async () => {
    expect(DEFAULT_OCTEN_BASE_URL).toBe('https://api.octen.ai');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          code: 0,
          msg: 'success',
          data: {
            results: [
              {
                title: 'Octen Result',
                url: 'https://example.org/octen',
                highlight: 'Highlighted text',
                time_published: '2026-05-01T00:00:00Z',
              },
            ],
          },
        },
      },
      {
        status: 403,
        body: { code: 403, msg: 'Insufficient balance' },
      },
      {
        status: 200,
        body: { code: 5001, msg: 'internal biz err', data: { results: [] } },
      },
    ]);
    const search = new OctenSearchProvider({ apiKey: 'oct-key', transport, clock });
    const rows = await search.search({ query: 'rust async', limit: 150, freshness: 'py', signal });
    expect(rows).toEqual([
      { title: 'Octen Result', url: 'https://example.org/octen', snippet: 'Highlighted text', published_at: '2026-05-01T00:00:00Z' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.octen.ai/search',
      method: 'POST',
      headers: { Authorization: 'Bearer oct-key' },
      body: {
        query: 'rust async',
        count: 100,
        result_type: 'dynamic',
        format: 'markdown',
        highlight: { enable: true },
        full_content: { enable: false },
        time_range: 'year',
      },
      redirect: 'manual',
    });

    await expect(search.search({ query: 'q', limit: 5, signal })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      data: { status: 403, reason: 'insufficient_balance' },
    });
    await expect(search.search({ query: 'q', limit: 5, signal })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
    });

    // Rejects query > 500 characters
    await expect(search.search({ query: 'a'.repeat(501), limit: 5, signal })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      data: { characters: 501, max_characters: 500 },
    });

    // full_content: true prioritizes full_content over highlight when both are present
    const fullContentTransport = new SequenceTransport([
      {
        status: 200,
        body: {
          code: 0,
          data: {
            results: [
              {
                title: 'Full Page Result',
                url: 'https://example.org/full',
                highlight: 'Short highlight',
                full_content: 'Full extracted page body content',
              },
            ],
          },
        },
      },
    ]);
    const fullSearch = new OctenSearchProvider({ apiKey: 'oct-key', fullContent: true, transport: fullContentTransport, clock });
    await expect(fullSearch.search({ query: 'full test', limit: 5, signal })).resolves.toEqual([
      { title: 'Full Page Result', url: 'https://example.org/full', snippet: 'Full extracted page body content' },
    ]);

    const extractTransport = new SequenceTransport([
      {
        status: 200,
        body: {
          code: 0,
          data: {
            results: [
              { url: 'https://example.com/article', status: 'success', title: 'Octen Page', full_content: 'Plain extracted text' },
            ],
          },
        },
      },
      {
        status: 200,
        body: {
          code: 0,
          data: {
            results: [{ url: 'https://example.com/article', status: 'failed', full_content: 'ignored' }],
          },
        },
      },
    ]);
    const extract = new OctenExtractFetchProvider({ apiKey: 'oct-key', transport: extractTransport, clock });
    const doc = await extract.fetch(fetchReq('https://example.com/article', 'text'));
    expect(extractTransport.requests[0]).toMatchObject({
      url: 'https://api.octen.ai/extract',
      body: { urls: ['https://example.com/article'], mode: 'auto', format: 'text' },
    });
    expect(doc).toMatchObject({ title: 'Octen Page', content: 'Plain extracted text', media_type: 'text/plain' });

    await expect(extract.fetch(fetchReq())).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: false });
  });
});

describe('3. Serper (Dual Host Search/News + Root Scrape)', () => {
  it('uses dual hosts, X-API-KEY, tbs freshness, filters relative dates, and scrapes at root preserving prefix', async () => {
    expect(DEFAULT_SERPER_SEARCH_BASE_URL).toBe('https://google.serper.dev');
    expect(DEFAULT_SERPER_SCRAPE_BASE_URL).toBe('https://scrape.serper.dev');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          organic: [
            { title: 'Rel Date', link: 'https://rel.example', snippet: 'Snippet 1', date: '2 weeks ago' },
            { title: 'Abs Date', link: 'https://abs.example', snippet: 'Snippet 2', date: '2026-03-10' },
          ],
        },
      },
      {
        status: 200,
        body: {
          news: [
            { title: 'News Story', link: 'https://news.example/1', snippet: 'Breaking', date: 'Mar 12, 2026', source: 'Reuters' },
          ],
        },
      },
      {
        status: 200,
        body: {
          text: 'Plain text',
          markdown: '# Scraped MD',
          metadata: { title: 'Scraped Title' },
        },
      },
    ]);

    const search = new SerperSearchProvider({ apiKey: 'serp-key', transport, clock });
    const news = new SerperNewsProvider({ apiKey: 'serp-key', transport, clock });
    const scrape = new SerperScrapeFetchProvider({
      apiKey: 'serp-key',
      baseUrl: 'https://relay.example/raw/91',
      authMode: 'bearer',
      transport,
      clock,
    });

    const organic = await search.search({ query: 'typescript', limit: 10, freshness: 'pw', signal });
    expect(organic).toEqual([
      { title: 'Rel Date', url: 'https://rel.example', snippet: 'Snippet 1' },
      { title: 'Abs Date', url: 'https://abs.example', snippet: 'Snippet 2', published_at: '2026-03-10' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://google.serper.dev/search',
      headers: { 'X-API-KEY': 'serp-key' },
      body: { q: 'typescript', num: 10, tbs: 'qdr:w' },
      redirect: 'manual',
      auth_injection: { kind: 'header', name: 'X-API-KEY' },
    });

    const newsRows = await news.search({ query: 'ai', limit: 5, freshness: 'pd', signal });
    expect(newsRows).toEqual([
      { title: 'News Story', url: 'https://news.example/1', snippet: 'Breaking', published_at: 'Mar 12, 2026', site_name: 'Reuters' },
    ]);
    expect(transport.requests[1]).toMatchObject({
      url: 'https://google.serper.dev/news',
      body: { q: 'ai', num: 5, tbs: 'qdr:d' },
    });

    const scraped = await scrape.fetch(fetchReq('https://example.com/article', 'markdown'));
    expect(transport.requests[2]).toMatchObject({
      url: 'https://relay.example/raw/91/',
      method: 'POST',
      headers: { Authorization: 'Bearer serp-key' },
      body: { url: 'https://example.com/article', includeMarkdown: true },
      redirect: 'manual',
    });
    expect(scraped).toMatchObject({ title: 'Scraped Title', content: '# Scraped MD', media_type: 'text/markdown' });
  });
});

describe('4. Nimble (v2 Search + Extract with non-SSRF blocked fallback)', () => {
  it('searches /v2/search and maps HTTP 200 status=blocked to PROVIDER_UNAVAILABLE (never FETCH_BLOCKED)', async () => {
    expect(DEFAULT_NIMBLE_BASE_URL).toBe('https://sdk.nimbleway.com');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: [{ title: 'Node Packages', url: 'https://nodejs.org/api/packages.html', description: 'ESM exports' }],
        },
      },
      {
        status: 200,
        body: {
          task_id: 'tsk_1',
          url: 'https://example.com/article',
          status: 'success',
          data: { markdown: '# Main Content' },
        },
      },
      {
        status: 200,
        body: {
          task_id: 'tsk_2',
          url: 'https://example.com/article',
          status: 'blocked',
          status_code: 403,
          data: {},
        },
      },
    ]);
    const search = new NimbleSearchProvider({ apiKey: 'nmb-key', searchDepth: 'lite', transport, clock });
    const extract = new NimbleExtractFetchProvider({ apiKey: 'nmb-key', transport, clock });

    const rows = await search.search({ query: 'esm', limit: 8, freshness: 'py', signal });
    expect(rows).toEqual([{ title: 'Node Packages', url: 'https://nodejs.org/api/packages.html', snippet: 'ESM exports' }]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://sdk.nimbleway.com/v2/search',
      headers: { Authorization: 'Bearer nmb-key' },
      body: { query: 'esm', max_results: 8, search_depth: 'lite', time_range: 'year' },
      redirect: 'manual',
    });

    const okDoc = await extract.fetch(fetchReq());
    expect(transport.requests[1]).toMatchObject({
      url: 'https://sdk.nimbleway.com/v2/extract',
      body: { url: 'https://example.com/article', formats: ['markdown'], markdown_backend: 'main_content', render: 'auto' },
    });
    expect(okDoc).toMatchObject({ content: '# Main Content', media_type: 'text/markdown' });

    await expect(extract.fetch(fetchReq())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      data: { task_status: 'blocked', status: 403 },
    });
  });

  it('allows fetch chain fallback when nimble returns HTTP 200 status=blocked', async () => {
    const root = await tempRoot('nb-search-nimble-chain-');
    const transport = new SequenceTransport([
      { status: 200, body: { task_id: 'tsk_blk', url: 'https://example.com/protected', status: 'blocked', data: {} } },
      { status: 200, body: '# Recovered via Jina', headers: { 'content-type': 'text/plain' } },
    ]);
    const app = createRuntimeComposition({ NB_SEARCH_HOME: root, TEST_NIMBLE_KEY: 'nmb-test' }, {
      cwd: root,
      homeDirectory: root,
      transport,
      config: {
        home: root,
        jobs_root: join(root, 'jobs'),
        credential_slots: {
          'nimble.default': { provider_id: 'nimble', env: 'TEST_NIMBLE_KEY' },
        },
        provider_instances: {
          'nimble.default': { provider_id: 'nimble', enabled: true, credential_slot_id: 'nimble.default', options: {} },
        },
        lanes: {
          'nimble.extract': { provider_instance_id: 'nimble.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
        },
        defaults: {
          fetch_chain: [{ input_kind: 'url', pipelines: ['nimble.extract', 'jina.reader'] }],
        },
      },
    });
    const res = await app.runtime.fetch({ url: 'https://example.com/protected' });
    expect(res).toMatchObject({
      status: 'succeeded',
      documents: [{ source_lane: 'jina.reader', content: '# Recovered via Jina' }],
      lane_outcomes: [
        { lane: 'nimble.extract', error: { code: 'PROVIDER_UNAVAILABLE' } },
        { lane: 'jina.reader', state: 'succeeded' },
      ],
    });
  });
});

describe('5. You.com (ydc-index.io Search + Extract)', () => {
  it('uses ydc-index.io, merges & deduplicates web+news results, and extracts contents.full_page.markdown', async () => {
    expect(DEFAULT_YOU_BASE_URL).toBe('https://ydc-index.io');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: {
            web: [
              { url: 'https://example.com/a?utm_source=x', title: 'Web A', description: 'Desc A', page_age: '2026-11-10T00:00:00Z' },
            ],
            news: [
              { url: 'https://example.com/a', title: 'Duplicate A', description: 'Should dedupe' },
              { url: 'https://news.example.com/b', title: 'News B', snippets: ['Part 1', 'Part 2'] },
            ],
          },
        },
      },
      {
        status: 200,
        body: {
          url: 'https://example.com/article',
          title: 'You Page',
          contents: { full_page: { markdown: '# You Content' } },
        },
      },
      {
        status: 429,
        body: { error: 'spend_cap_exceeded' },
      },
    ]);
    const search = new YouSearchProvider({ apiKey: 'ydc-key', transport, clock });
    const extract = new YouExtractFetchProvider({ apiKey: 'ydc-key', transport, clock });

    const rows = await search.search({ query: 'webgpu', limit: 10, freshness: 'pm', signal });
    expect(rows).toEqual([
      { title: 'Web A', url: 'https://example.com/a?utm_source=x', snippet: 'Desc A', published_at: '2026-11-10T00:00:00Z' },
      { title: 'News B', url: 'https://news.example.com/b', snippet: 'Part 1 … Part 2' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://ydc-index.io/v1/search',
      headers: { 'X-API-Key': 'ydc-key' },
      body: { query: 'webgpu', count: 10, freshness: 'month' },
      redirect: 'manual',
    });

    const doc = await extract.fetch(fetchReq('https://example.com/article', 'markdown'));
    expect(transport.requests[1]).toMatchObject({
      url: 'https://ydc-index.io/v1/extract',
      body: { url: 'https://example.com/article', full_page: { extraction_formats: ['markdown'] }, extraction_source: 'blend' },
    });
    expect(doc).toMatchObject({ title: 'You Page', content: '# You Content', media_type: 'text/markdown' });

    await expect(search.search({ query: 'q', limit: 5, signal })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      data: { status: 429, reason: 'spend_cap_exceeded' },
    });

    // Explicitly rejects forbidden api.you.com host in validate() and constructors, while allowing custom relays
    expect(() => youRegistration.validate?.('you.default', {
      provider_id: 'you',
      enabled: true,
      search_base_url: 'https://api.you.com',
      options: {},
    })).toThrow(/ydc-index\.io/);
    expect(() => new YouSearchProvider({ apiKey: 'ydc-key', baseUrl: 'https://api.you.com', transport })).toThrow(/ydc-index\.io/);
    expect(() => new YouSearchProvider({ apiKey: 'ydc-key', baseUrl: 'https://api.you.com.', transport })).toThrow(/ydc-index\.io/);
    expect(() => new YouExtractFetchProvider({ apiKey: 'ydc-key', baseUrl: 'https://api.you.com/v1', transport })).toThrow(/ydc-index\.io/);
    expect(() => youRegistration.validate?.('you.relay', {
      provider_id: 'you',
      enabled: true,
      base_url: 'https://relay.example/you',
      options: {},
    })).not.toThrow();
  });
});

describe('6. Linkup (Search + Fetch)', () => {
  it('computes fromDate from freshness + request_time_utc, caps maxResults to 20, and fetches markdown', async () => {
    expect(DEFAULT_LINKUP_BASE_URL).toBe('https://api.linkup.so');
    expect(linkupRegistration.descriptor.option_keys).toEqual(['depth', 'mode']);
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: [
            {
              type: 'text',
              name: 'EU AI Act',
              url: 'https://ec.europa.eu/ai-act',
              content: 'Compliance timeline',
              publishedAt: '2026-08-02T00:00:00Z',
            },
          ],
        },
      },
      {
        status: 200,
        body: { markdown: '# Linkup Fetch\n\nBody text' },
      },
    ]);
    const search = new LinkupSearchProvider({ apiKey: 'lk-key', depth: 'fast', transport, clock });
    const fetcher = new LinkupFetchProvider({ apiKey: 'lk-key', mode: 'pro', transport, clock });

    const rows = await search.search({
      query: 'eu ai act',
      limit: 50,
      freshness: 'pw',
      request_time_utc: '2026-06-15T12:00:00.000Z',
      signal,
    });
    expect(rows).toEqual([
      { title: 'EU AI Act', url: 'https://ec.europa.eu/ai-act', snippet: 'Compliance timeline', published_at: '2026-08-02T00:00:00Z' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.linkup.so/v1/search',
      headers: { Authorization: 'Bearer lk-key' },
      body: {
        q: 'eu ai act',
        depth: 'fast',
        outputType: 'searchResults',
        maxResults: 20,
        fromDate: '2026-06-08',
        includeImages: false,
      },
      redirect: 'manual',
    });

    const doc = await fetcher.fetch(fetchReq('https://example.com/article', 'markdown'));
    expect(transport.requests[1]).toMatchObject({
      url: 'https://api.linkup.so/v1/fetch',
      body: { url: 'https://example.com/article', mode: 'pro', renderJs: false, includeRawContent: false },
    });
    expect(doc).toMatchObject({ content: '# Linkup Fetch\n\nBody text', media_type: 'text/markdown' });
  });
});

describe('7. DeepSeek (Tools Search + Fetch)', () => {
  it('enforces 128 Unicode char cap, conditionally appends after:YYYY-MM-DD, and maps summary/snippet/site_name', async () => {
    expect(DEFAULT_DEEPSEEK_BASE_URL).toBe('https://api.deepseek.com');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          results: [
            {
              title: 'DS Search Docs',
              url: 'https://api-docs.deepseek.com/guides/search',
              summary: 'Detailed summary',
              snippet: 'Short snippet',
              date: '2026-11-27T00:00:00Z',
              site_name: 'DeepSeek Docs',
            },
          ],
        },
      },
      { status: 200, body: { results: [] } },
      { status: 200, body: { results: [] } },
      { status: 200, body: { title: 'DS Page', content: '# DeepSeek Fetch' } },
    ]);
    const search = new DeepSeekSearchProvider({ apiKey: 'ds-key', transport, clock });
    const fetcher = new DeepSeekFetchProvider({ apiKey: 'ds-key', transport, clock });

    // Appends after:YYYY-MM-DD when query lacks after: and stays <= 128 chars
    const rows = await search.search({
      query: 'deepseek api',
      limit: 60,
      freshness: 'pd',
      request_time_utc: '2026-06-15T12:00:00.000Z',
      signal,
    });
    expect(rows).toEqual([
      {
        title: 'DS Search Docs',
        url: 'https://api-docs.deepseek.com/guides/search',
        snippet: 'Detailed summary',
        published_at: '2026-11-27T00:00:00Z',
        site_name: 'DeepSeek Docs',
      },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.deepseek.com/v1/tools/search',
      headers: { Authorization: 'Bearer ds-key' },
      body: { query: 'deepseek api after:2026-06-14', count: 50, need_content: false },
      redirect: 'manual',
    });

    // Does NOT duplicate after: if already present
    await search.search({ query: 'deepseek after:2026-01-01', limit: 5, freshness: 'pw', signal });
    expect((transport.requests[1]!.body as Record<string, unknown>)['query']).toBe('deepseek after:2026-01-01');

    // Does NOT append after: if appending would exceed 128 chars
    const nearLimit = 'a'.repeat(120);
    await search.search({ query: nearLimit, limit: 5, freshness: 'pw', signal });
    expect((transport.requests[2]!.body as Record<string, unknown>)['query']).toBe(nearLimit);

    // Rejects > 128 Unicode characters (including surrogate-pair emoji counted as 1 char each)
    await expect(search.search({ query: '😀'.repeat(129), limit: 5, signal })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      data: { characters: 129, max_characters: 128 },
    });

    const doc = await fetcher.fetch(fetchReq('https://example.com/article', 'markdown'));
    expect(transport.requests[3]).toMatchObject({
      url: 'https://api.deepseek.com/v1/tools/fetch',
      body: { url: 'https://example.com/article' },
    });
    expect(doc).toMatchObject({ title: 'DS Page', content: '# DeepSeek Fetch' });
  });
});

describe('8. Valyu (v1 Search + Contents with 206 support, 202 rejection & target 404 isolation)', () => {
  it('accepts 200/206 on search and contents, rejects 202 async receipt, and maps target 404 without quarantining API key', async () => {
    expect(DEFAULT_VALYU_BASE_URL).toBe('https://api.valyu.ai');
    const transport = new SequenceTransport([
      {
        status: 206,
        body: {
          success: true,
          results: [
            {
              title: 'Solid Electrolyte',
              url: 'https://arxiv.org/abs/2602.12345',
              description: 'Battery paper',
              publication_date: '2026-02-14',
              source: 'valyu/valyu-arxiv',
            },
          ],
        },
      },
      { status: 200, body: { success: false, results: [] } },
      {
        status: 206,
        body: {
          success: true,
          results: [
            {
              url: 'https://example.com/article',
              status: 'success',
              title: 'Valyu Content',
              content: '# Valyu Body',
              final_url: 'https://example.com/article',
              http_status: 200,
            },
          ],
        },
      },
      { status: 202, body: { job_id: 'job_async_1', poll_url: 'https://api.valyu.ai/v1/jobs/1' } },
    ]);

    const search = new ValyuSearchProvider({ apiKey: 'val-key', transport, clock });
    const contents = new ValyuContentsFetchProvider({ apiKey: 'val-key', transport, clock });

    const rows = await search.search({ query: 'battery', limit: 30, freshness: 'pm', request_time_utc: '2026-06-15T12:00:00.000Z', signal });
    expect(rows).toEqual([
      {
        title: 'Solid Electrolyte',
        url: 'https://arxiv.org/abs/2602.12345',
        snippet: 'Battery paper',
        published_at: '2026-02-14',
        site_name: 'valyu/valyu-arxiv',
      },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.valyu.ai/v1/search',
      headers: { 'X-API-Key': 'val-key' },
      body: { query: 'battery', max_num_results: 20, search_type: 'all', fast_mode: true, start_date: '2026-05-16' },
      redirect: 'manual',
    });

    await expect(search.search({ query: 'fail', limit: 5, signal })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: false });

    const doc = await contents.fetch(fetchReq());
    expect(doc).toMatchObject({ title: 'Valyu Content', content: '# Valyu Body' });
    expect(transport.requests[2]).toMatchObject({
      url: 'https://api.valyu.ai/v1/contents',
      body: { urls: ['https://example.com/article'], extract_effort: 'auto' },
    });

    await expect(contents.fetch(fetchReq())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      data: { status: 202, reason: 'async_receipt_unsupported' },
    });

    // Verify target http_status 401/404/410 (even with status:'success') maps to FETCH_HTTP_ERROR and NEVER quarantines the Valyu API key
    const schedTransport = new SequenceTransport([
      { status: 200, body: { success: true, results: [{ url: 'https://example.com/401', status: 'failed', http_status: 401 }] } },
      { status: 200, body: { success: true, results: [{ url: 'https://example.com/404-soft', status: 'success', http_status: 404, content: '404 Not Found HTML' }] } },
      { status: 200, body: { success: true, results: [{ url: 'https://example.com/410', status: 'not_found', http_status: 410 }] } },
      { status: 200, body: { success: true, results: [{ url: 'https://example.com/ok', status: 'success', http_status: 200, content: 'Still alive!' }] } },
    ]);
    const scheduler = new KeyScheduler(
      'valyu.default',
      { provider_id: 'valyu', enabled: true, options: {} },
      { credential_slot_id: 'valyu.default', provider_id: 'valyu', value: 'val-live-key', values: ['val-live-key'], worker_grant: { kind: 'environment', name: 'NB_SEARCH_VALYU_API_KEY' } },
      schedTransport,
      clock,
    );
    const scheduledContents = new ValyuContentsFetchProvider({ apiKey: 'val-live-key', transport: scheduler, clock });
    await expect(scheduledContents.fetch(fetchReq('https://example.com/401'))).rejects.toMatchObject({ code: 'FETCH_HTTP_ERROR', data: { status: 401 } });
    await expect(scheduledContents.fetch(fetchReq('https://example.com/404-soft'))).rejects.toMatchObject({ code: 'FETCH_HTTP_ERROR', data: { status: 404 } });
    await expect(scheduledContents.fetch(fetchReq('https://example.com/410'))).rejects.toMatchObject({ code: 'FETCH_HTTP_ERROR', data: { status: 410 } });
    await expect(scheduledContents.fetch(fetchReq('https://example.com/ok'))).resolves.toMatchObject({ content: 'Still alive!' });
  });
});

describe('9. Kagi (v1 Search/Extract + v0 Bot Legacy with PROVIDER_PORTS_PARTIAL)', () => {
  it('supports v1 POST /search (idempotent /api/v1 without double v1) and HTTPS-only /extract', async () => {
    expect(DEFAULT_KAGI_BASE_URL).toBe('https://kagi.com/api/v1');
    expect(DEFAULT_KAGI_V0_BASE_URL).toBe('https://kagi.com/api/v0');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          data: {
            search: [{ url: 'https://www.sqlite.org/wal.html', title: 'SQLite WAL', snippet: 'Concurrency', time: '2026-01-15T00:00:00Z' }],
          },
        },
      },
      {
        status: 200,
        body: {
          data: [{ url: 'https://www.sqlite.org/wal.html', markdown: '# WAL Mode' }],
        },
      },
    ]);
    const search = new KagiSearchProvider({ apiKey: 'kagi-key', baseUrl: 'https://kagi.com/api/v1/search', transport, clock });
    const extract = new KagiExtractFetchProvider({ apiKey: 'kagi-key', transport, clock });

    const rows = await search.search({ query: 'sqlite wal', limit: 10, freshness: 'py', request_time_utc: '2026-06-15T12:00:00.000Z', signal });
    expect(rows).toEqual([
      { title: 'SQLite WAL', url: 'https://www.sqlite.org/wal.html', snippet: 'Concurrency', published_at: '2026-01-15T00:00:00Z' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://kagi.com/api/v1/search',
      method: 'POST',
      headers: { Authorization: 'Bearer kagi-key' },
      body: { query: 'sqlite wal', workflow: 'search', format: 'json', limit: 10, filters: { after: '2025-06-15' } },
      redirect: 'manual',
      auth_injection: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
    });

    const doc = await extract.fetch(fetchReq('https://www.sqlite.org/wal.html', 'markdown'));
    expect(transport.requests[1]).toMatchObject({
      url: 'https://kagi.com/api/v1/extract',
      method: 'POST',
      body: { pages: [{ url: 'https://www.sqlite.org/wal.html' }] },
    });
    expect(doc).toMatchObject({ content: '# WAL Mode', final_url: 'https://www.sqlite.org/wal.html' });

    // Non-HTTPS URL rejected for Kagi v1 extract
    await expect(extract.fetch(fetchReq('http://insecure.example.com/page'))).rejects.toMatchObject({
      code: 'FETCH_PIPELINE_UNSUPPORTED',
    });
  });

  it('supports v0 GET /search with Bot auth_injection, filters t===0, and omits fetch.extract (PROVIDER_PORTS_PARTIAL)', async () => {
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          data: [
            { t: 0, url: 'https://example.org/v0', title: 'Legacy Result', snippet: 'Legacy snippet', published: '2025-11-01' },
            { t: 1, list: ['related query 1', 'related query 2'] },
          ],
        },
      },
    ]);
    const v0Search = new KagiSearchProvider({ apiKey: 'kagi-bot-token', apiVersion: 'v0', transport, clock });
    const rows = await v0Search.search({ query: 'kagi v0', limit: 5, signal });
    expect(rows).toEqual([
      { title: 'Legacy Result', url: 'https://example.org/v0', snippet: 'Legacy snippet', published_at: '2025-11-01' },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://kagi.com/api/v0/search?q=kagi+v0&limit=5',
      method: 'GET',
      headers: { Authorization: 'Bot kagi-bot-token' },
      redirect: 'manual',
      auth_injection: { kind: 'header', name: 'Authorization', prefix: 'Bot ' },
    });

    // Verify registration omits fetch.extract in v0 and triggers PROVIDER_PORTS_PARTIAL in capabilities
    const root = await tempRoot('nb-search-kagi-v0-');
    const app = createRuntimeComposition({ NB_SEARCH_HOME: root, TEST_KAGI_KEY: 'kagi-v0-key' }, {
      cwd: root,
      homeDirectory: root,
      config: {
        home: root,
        jobs_root: join(root, 'jobs'),
        credential_slots: {
          'kagi.default': { provider_id: 'kagi', env: 'TEST_KAGI_KEY' },
        },
        provider_instances: {
          'kagi.default': { provider_id: 'kagi', enabled: true, credential_slot_id: 'kagi.default', options: { api_version: 'v0' } },
        },
        lanes: {
          'kagi.search': { provider_instance_id: 'kagi.default', operation_id: 'search', latency: 'fast', cost: 'cheap' },
          'kagi.extract': { provider_instance_id: 'kagi.default', operation_id: 'extract', latency: 'medium', cost: 'cheap' },
        },
      },
    });
    const caps = await app.runtime.capabilities();
    const inst = caps.providers.instances.find((i) => i.id === 'kagi.default');
    expect(inst?.availability).toBe('ready');
    expect(inst?.issues.map((i) => i.code)).toContain('PROVIDER_PORTS_PARTIAL');
    expect(caps.search.lanes.find((l) => l.id === 'kagi.search')?.availability).toBe('ready');
    expect(caps.fetch.pipelines.find((p) => p.id === 'kagi.extract')?.availability).toBe('unavailable');
  });
});

describe('10. Bocha (Web Search)', () => {
  it('posts /v1/web-search with mapped freshness, checks code, and maps data.webPages.value[]', async () => {
    expect(DEFAULT_BOCHA_BASE_URL).toBe('https://api.bocha.cn');
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          code: 200,
          data: {
            webPages: {
              value: [
                {
                  name: '博查搜索',
                  url: 'https://bocha.cn/docs',
                  summary: '中文摘要内容',
                  snippet: '短摘要',
                  datePublished: '2026-06-01T00:00:00Z',
                  siteName: 'Bocha',
                },
              ],
            },
          },
        },
      },
      { status: 200, body: { code: 429, msg: 'rate limited' } },
      { status: 200, body: { code: 50001, msg: 'upstream failure' } },
    ]);
    const search = new BochaSearchProvider({ apiKey: 'bocha-key', transport, clock });
    const rows = await search.search({ query: '中文检索', limit: 80, freshness: 'pw', signal });
    expect(rows).toEqual([
      {
        title: '博查搜索',
        url: 'https://bocha.cn/docs',
        snippet: '中文摘要内容',
        published_at: '2026-06-01T00:00:00Z',
        site_name: 'Bocha',
      },
    ]);
    expect(transport.requests[0]).toMatchObject({
      url: 'https://api.bocha.cn/v1/web-search',
      headers: { Authorization: 'Bearer bocha-key' },
      body: { query: '中文检索', count: 50, summary: true, freshness: 'oneWeek' },
      redirect: 'manual',
    });

    await expect(search.search({ query: 'q', limit: 5, signal })).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT', retryable: true });
    await expect(search.search({ query: 'q', limit: 5, signal })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: false });
  });
});

describe('11. Hacker News (Keyless Algolia Search)', () => {
  it('queries /api/v1/search with numericFilters for freshness and falls back to HN item URL when url is missing', async () => {
    expect(DEFAULT_HACKERNEWS_BASE_URL).toBe('https://hn.algolia.com');
    expect(hackernewsRegistration.descriptor.activation).toEqual({ credential: 'none', endpoint: 'optional' });
    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          hits: [
            {
              objectID: '42001',
              title: 'Show HN: nb-search',
              url: 'https://github.com/nb-corp/nb-search',
              author: 'alice',
              points: 180,
              num_comments: 42,
              created_at: '2026-06-14T10:00:00Z',
            },
            {
              objectID: '42002',
              title: 'Ask HN: Best search APIs?',
              url: null,
              story_text: '<p>What are your favorite APIs?</p>',
              author: 'bob',
              created_at: '2026-06-14T11:00:00Z',
            },
          ],
        },
      },
    ]);
    const search = new HackerNewsSearchProvider({ transport, clock });
    const rows = await search.search({
      query: 'search api',
      limit: 100,
      freshness: 'pd',
      request_time_utc: '2026-06-15T12:00:00.000Z',
      signal,
    });
    expect(rows).toEqual([
      {
        title: 'Show HN: nb-search',
        url: 'https://github.com/nb-corp/nb-search',
        snippet: 'Hacker News story (by alice, 180 points, 42 comments)',
        published_at: '2026-06-14T10:00:00Z',
        site_name: 'Hacker News',
      },
      {
        title: 'Ask HN: Best search APIs?',
        url: 'https://news.ycombinator.com/item?id=42002',
        snippet: 'What are your favorite APIs?',
        published_at: '2026-06-14T11:00:00Z',
        site_name: 'Hacker News',
      },
    ]);
    const reqUrl = new URL(transport.requests[0]!.url);
    expect(reqUrl.origin + reqUrl.pathname).toBe('https://hn.algolia.com/api/v1/search');
    expect(reqUrl.searchParams.get('query')).toBe('search api');
    expect(reqUrl.searchParams.get('hitsPerPage')).toBe('50');
    expect(reqUrl.searchParams.get('tags')).toBe('story');
    expect(reqUrl.searchParams.get('numericFilters')).toBe(`created_at_i>${String(Math.floor((Date.parse('2026-06-15T12:00:00.000Z') - 86_400_000) / 1000))}`);
  });
});

describe('12. Wikipedia (Keyless MediaWiki Search)', () => {
  it('validates language regex, strips HTML snippets, and builds canonical wiki URLs for language or custom base_url', async () => {
    expect(DEFAULT_WIKIPEDIA_BASE_URL).toBe('https://en.wikipedia.org');
    expect(wikipediaRegistration.descriptor.activation).toEqual({ credential: 'none', endpoint: 'optional' });
    expect(wikipediaRegistration.descriptor.fetch_operations).toEqual([]);

    // Rejects invalid language values
    for (const bad of ['EN', 'en/../../evil', 'a', 'english_us', 'en.wikipedia.org']) {
      expect(() => wikipediaRegistration.validate?.('wikipedia.default', {
        provider_id: 'wikipedia',
        enabled: true,
        options: { language: bad },
      })).toThrow(/language/i);
    }

    const transport = new SequenceTransport([
      {
        status: 200,
        body: {
          query: {
            search: [
              {
                title: 'TypeScript',
                snippet: '<span class="searchmatch">TypeScript</span> is a strongly typed language &amp; superset.',
                timestamp: '2026-06-01T08:00:00Z',
              },
              {
                title: 'Node.js runtime',
                snippet: 'JavaScript <b>runtime</b>.',
              },
            ],
          },
        },
      },
      {
        status: 200,
        body: {
          query: {
            search: [{ title: 'Mirror Article', snippet: 'Cached <em>copy</em>' }],
          },
        },
      },
    ]);

    const zhSearch = new WikipediaSearchProvider({ transport, language: 'zh-yue', clock });
    const rows = await zhSearch.search({ query: 'TypeScript', limit: 20, signal });
    expect(rows).toEqual([
      {
        title: 'TypeScript',
        url: 'https://zh-yue.wikipedia.org/wiki/TypeScript',
        snippet: 'TypeScript is a strongly typed language & superset.',
        site_name: 'Wikipedia',
      },
      {
        title: 'Node.js runtime',
        url: 'https://zh-yue.wikipedia.org/wiki/Node.js_runtime',
        snippet: 'JavaScript runtime.',
        site_name: 'Wikipedia',
      },
    ]);
    const reqUrl = new URL(transport.requests[0]!.url);
    expect(reqUrl.origin + reqUrl.pathname).toBe('https://zh-yue.wikipedia.org/w/api.php');
    expect(reqUrl.searchParams.get('action')).toBe('query');
    expect(reqUrl.searchParams.get('list')).toBe('search');
    expect(reqUrl.searchParams.get('format')).toBe('json');
    expect(reqUrl.searchParams.get('utf8')).toBe('1');
    expect(reqUrl.searchParams.get('srsearch')).toBe('TypeScript');
    expect(reqUrl.searchParams.get('srlimit')).toBe('20');

    const mirrorSearch = new WikipediaSearchProvider({ transport, baseUrl: 'https://wiki.internal.example/mirror', clock });
    const mirrorRows = await mirrorSearch.search({ query: 'Mirror', limit: 5, signal });
    expect(mirrorRows).toEqual([
      {
        title: 'Mirror Article',
        url: 'https://wiki.internal.example/wiki/Mirror_Article',
        snippet: 'Cached copy',
        site_name: 'Wikipedia',
      },
    ]);
    expect(new URL(transport.requests[1]!.url).pathname).toBe('/mirror/w/api.php');
  });
});

describe('Cross-cutting: split base URLs, per-op auth_mode, non-URL rejection, redaction & KeyScheduler rotation', () => {
  it('resolves split search/fetch URLs and per-operation auth_mode through ProviderRegistration.create', async () => {
    const transport = new SequenceTransport([
      { status: 200, body: { organic: [{ title: 'Split Search', link: 'https://split.example', snippet: 'ok' }] } },
      { status: 200, body: { markdown: '# Split Scrape', metadata: { title: 'Split' } } },
    ]);
    const ports = serperRegistration.create({
      instance_id: 'serper.split',
      instance: {
        provider_id: 'serper',
        enabled: true,
        credential_slot_id: 'serper.split',
        search_base_url: 'https://gw.example/serper-search',
        fetch_base_url: 'https://gw.example/serper-scrape',
        search_auth_mode: 'x-api-key',
        fetch_auth_mode: 'bearer',
        options: { gl: 'us', hl: 'en' },
      },
      credential: {
        credential_slot_id: 'serper.split',
        provider_id: 'serper',
        value: 'split-secret-key',
        worker_grant: { kind: 'environment', name: 'NB_SEARCH_SERPER_API_KEY' },
      },
      transports: { http: transport },
      clock,
    });
    const searchOut = await ports.query['search']!.execute({
      query: 'split',
      limit: 5,
      request_time_utc: clock().toISOString(),
      signal,
    });
    expect(searchOut).toMatchObject({ channel: 'results', value: { results: [{ url: 'https://split.example' }] } });
    expect(transport.requests[0]).toMatchObject({
      url: 'https://gw.example/serper-search/search',
      headers: { 'X-API-Key': 'split-secret-key' },
      body: { q: 'split', num: 5, gl: 'us', hl: 'en' },
      redirect: 'manual',
    });

    const fetchOut = await ports.fetch['scrape']!.fetch(fetchReq('https://example.com/p', 'markdown'));
    expect(fetchOut).toMatchObject({ title: 'Split', content: '# Split Scrape' });
    expect(transport.requests[1]).toMatchObject({
      url: 'https://gw.example/serper-scrape/',
      headers: { Authorization: 'Bearer split-secret-key' },
      redirect: 'manual',
    });
  });

  it('rejects non-URL fetch inputs, redacts leaked secrets, and rotates Kagi v0 Bot tokens in KeyScheduler', async () => {
    const inlineReq: FetchProviderRequest = {
      source: { kind: 'inline_text', content: 'hello', media_type: 'text/plain' },
      representation: 'markdown',
      signal,
      max_source_bytes: 1024,
      max_response_bytes: 1024,
      max_content_chars: 1024,
      max_redirects: 0,
      file_scopes: [],
    };
    const dummyTransport = new SequenceTransport([]);
    const fetchers = [
      new PerplexityContextFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new OctenExtractFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new SerperScrapeFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new NimbleExtractFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new YouExtractFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new LinkupFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new DeepSeekFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new ValyuContentsFetchProvider({ apiKey: 'k', transport: dummyTransport }),
      new KagiExtractFetchProvider({ apiKey: 'k', transport: dummyTransport }),
    ];
    for (const fetcher of fetchers) {
      await expect(fetcher.fetch(inlineReq)).rejects.toMatchObject({ code: 'FETCH_PIPELINE_UNSUPPORTED' });
    }

    // Secret redaction on upstream error message + data.reason across rotated multi-key pool (checked via toPublic())
    const secret1 = 'ultra_secret_bocha_token_111';
    const secret2 = 'ultra_secret_bocha_token_222';
    const leakingTransport: HttpTransport = {
      async send<T>(req: HttpRequest) {
        const authHeader = req.headers?.['Authorization'] ?? '';
        const { NbSearchError } = await import('../src/errors.ts');
        if (authHeader.includes(secret1)) {
          return { status: 200, body: { code: 200, data: { webPages: { value: [] } } } as T };
        }
        throw new NbSearchError('PROVIDER_UNAVAILABLE', `Gateway rejected ${authHeader} at https://private.relay/bocha`, false, 'bocha', {
          data: { reason: `leaked ${secret2}` },
        });
      },
    };
    const bochaScheduler = new KeyScheduler(
      'bocha.default',
      { provider_id: 'bocha', enabled: true, key_strategy: 'round-robin', base_url: 'https://private.relay/bocha', options: {} },
      {
        credential_slot_id: 'bocha.default',
        provider_id: 'bocha',
        value: secret1,
        values: [secret1, secret2],
        worker_grant: { kind: 'environment', name: 'NB_SEARCH_BOCHA_API_KEY' },
      },
      leakingTransport,
      clock,
    );
    const bochaPorts = bochaRegistration.create({
      instance_id: 'bocha.default',
      instance: { provider_id: 'bocha', enabled: true, credential_slot_id: 'bocha.default', base_url: 'https://private.relay/bocha', options: {} },
      credential: {
        credential_slot_id: 'bocha.default',
        provider_id: 'bocha',
        value: secret1,
        values: [secret1, secret2],
        worker_grant: { kind: 'environment', name: 'NB_SEARCH_BOCHA_API_KEY' },
      },
      transports: { http: bochaScheduler },
      clock,
    });
    await bochaPorts.query['search']!.execute({ query: 'first', limit: 3, request_time_utc: clock().toISOString(), signal });
    let caught: { toPublic(): unknown } | undefined;
    try {
      await bochaPorts.query['search']!.execute({ query: 'second', limit: 3, request_time_utc: clock().toISOString(), signal });
    } catch (err) {
      caught = err as { toPublic(): unknown };
    }
    expect(caught).toBeDefined();
    const publicJson = JSON.stringify(caught!.toPublic());
    expect(publicJson).not.toContain(secret1);
    expect(publicJson).not.toContain(secret2);
    expect(publicJson).not.toContain('https://private.relay/bocha');

    // KeyScheduler rotates Kagi v0 Bot tokens via auth_injection
    const seenAuth: string[] = [];
    const kagiTransport: HttpTransport = {
      async send<T>(req: HttpRequest) {
        seenAuth.push(req.headers?.['Authorization'] ?? '');
        return { status: 200, body: { data: [] } as T };
      },
    };
    const scheduler = new KeyScheduler(
      'kagi.default',
      { provider_id: 'kagi', enabled: true, key_strategy: 'round-robin', options: { api_version: 'v0' } },
      { credential_slot_id: 'kagi.default', provider_id: 'kagi', value: 'bot-k1', values: ['bot-k1', 'bot-k2'], worker_grant: { kind: 'environment', name: 'NB_SEARCH_KAGI_API_KEY' } },
      kagiTransport,
      clock,
    );
    const kagiV0 = new KagiSearchProvider({ apiKey: 'bot-k1', apiVersion: 'v0', transport: scheduler, clock });
    await kagiV0.search({ query: 'one', limit: 3, signal });
    await kagiV0.search({ query: 'two', limit: 3, signal });
    expect(seenAuth).toEqual(['Bot bot-k1', 'Bot bot-k2']);
  });
});

