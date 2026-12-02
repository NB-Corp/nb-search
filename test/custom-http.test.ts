import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderInstanceConfig } from '../src/config-schema.ts';
import type { SecretBinding } from '../src/config-sources.ts';
import { NbSearchError } from '../src/errors.ts';
import { KeyScheduler } from '../src/key-scheduler.ts';
import {
  PROVIDER_METADATA_CATALOG,
  getProviderMetadata,
  listProviderMetadata,
} from '../src/provider-metadata.ts';
import { ProviderRegistry } from '../src/provider-registry.ts';
import {
  CustomHttpFetchProvider,
  CustomHttpSearchProvider,
  GuardedHttpTransport,
  createGuardedHttpTransport,
  customHttpOptionsSchema,
  customHttpReadiness,
  customHttpRegistration,
  extractPath,
  getCustomHttpOptionsJsonSchema,
  parseCustomHttpOptions,
} from '../src/providers/custom-http.ts';
import { FetchJsonTransport, type HttpRequest, type HttpResponse, type HttpTransport } from '../src/transport.ts';
import type { FetchProviderRequest, ProviderSearchRequest } from '../src/types.ts';

function mockTransport(
  handler: (request: HttpRequest) => HttpResponse | Promise<HttpResponse>,
): { transport: HttpTransport; requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const transport: HttpTransport = {
    async send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
      requests.push(request);
      return await handler(request) as HttpResponse<T>;
    },
  };
  return { transport, requests };
}

function makeSearchRequest(overrides: Partial<ProviderSearchRequest> = {}): ProviderSearchRequest {
  return {
    query: 'node 24 blocklist',
    limit: 5,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function makeFetchRequest(overrides: Partial<FetchProviderRequest> = {}): FetchProviderRequest {
  return {
    source: { kind: 'url', url: 'https://docs.example.com/guide/intro' },
    representation: 'markdown',
    signal: new AbortController().signal,
    max_source_bytes: 2 * 1024 * 1024,
    max_response_bytes: 2 * 1024 * 1024,
    max_content_chars: 50_000,
    max_redirects: 5,
    file_scopes: [],
    ...overrides,
  };
}

function makeInstance(overrides: Partial<ProviderInstanceConfig> = {}): ProviderInstanceConfig {
  return {
    provider_id: 'custom-http',
    enabled: true,
    options: {},
    ...overrides,
  };
}

function makeCredential(value: string, values?: readonly string[]): SecretBinding {
  return {
    credential_slot_id: 'custom.slot',
    provider_id: 'custom-http',
    value,
    ...(values === undefined ? {} : { values }),
    worker_grant: { kind: 'environment', name: 'NB_SEARCH_CUSTOM_KEY' },
  };
}

const activeServers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startLocalJsonServer(
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(address.port)}`;
}

describe('custom-http schema & JSON schema introspection', () => {
  it('emits clean discriminated-union JSON schema for GUI introspection', () => {
    const schema = getCustomHttpOptionsJsonSchema();
    const serialized = JSON.stringify(schema);
    expect(serialized).toContain('"mode"');
    expect(serialized).toContain('"bearer"');
    expect(serialized).toContain('"header_name"');
    expect(serialized).toContain('"query_param"');
    expect(serialized).toContain('"allow_private_network"');
    expect(serialized).toContain('"follow_redirects"');
    const props = schema['properties'] as Record<string, unknown>;
    expect(props).toBeDefined();
    expect(props['auth']).toBeDefined();
    expect(props['search']).toBeDefined();
    expect(props['fetch']).toBeDefined();
    expect(Array.isArray(schema['allOf'])).toBe(true);
    expect(serialized).toContain('"follow_redirects"');
    expect(serialized).toContain('"not"');
  });

  it('rejects unknown keys, GET with body, url+path conflict, and auth+follow_redirects', () => {
    expect(() => parseCustomHttpOptions({ unknown_flag: true })).toThrow(NbSearchError);

    expect(() => parseCustomHttpOptions({
      auth: { mode: 'bearer' },
      follow_redirects: true,
      search: {
        method: 'GET',
        url: 'https://api.example.test/search',
        response: { url_path: 'url' },
      },
    })).toThrow(/follow_redirects/i);

    expect(() => parseCustomHttpOptions({
      search: {
        method: 'GET',
        url: 'https://api.example.test/search',
        body: { q: '{{query}}' },
        response: { url_path: 'url' },
      },
    })).toThrow(/GET requests must not specify a body/i);

    expect(() => parseCustomHttpOptions({
      search: {
        method: 'POST',
        url: 'https://api.example.test/search',
        path: '/v1/search',
        response: { url_path: 'url' },
      },
    })).toThrow(/both url and path/i);
  });

  it('rejects restricted headers and case-insensitive duplicate headers', () => {
    for (const forbidden of [
      'Host',
      'Cookie',
      'Set-Cookie',
      'Connection',
      'Content-Length',
      'Transfer-Encoding',
      'Forwarded',
      'Proxy-Authorization',
      'Proxy-Custom',
      'X-Forwarded-For',
      'X-Forwarded-Host',
      'Metadata-Flavor',
    ]) {
      expect(() => parseCustomHttpOptions({
        headers: { [forbidden]: 'evil' },
      }), `expected ${forbidden} to be rejected in headers`).toThrow(NbSearchError);

      expect(() => parseCustomHttpOptions({
        auth: { mode: 'header', header_name: forbidden },
      }), `expected ${forbidden} to be rejected in auth.header_name`).toThrow(NbSearchError);
    }

    expect(() => parseCustomHttpOptions({
      headers: { 'X-Custom-Header': 'a', 'x-custom-header': 'b' },
    })).toThrow(/Duplicate HTTP header/i);

    expect(() => parseCustomHttpOptions({
      auth: { mode: 'none' },
      follow_redirects: true,
      headers: { 'X-Vendor-Secret': 'static-secret' },
    })).toThrow(/cannot be combined with follow_redirects/i);

    expect(customHttpOptionsSchema.safeParse({
      auth: { mode: 'none' },
      follow_redirects: true,
      headers: { Accept: 'application/json', 'User-Agent': 'nb-search-test' },
    }).success).toBe(true);

    expect(() => parseCustomHttpOptions({
      search: {
        method: 'GET',
        url: 'https://api.example.test/v1/../admin',
        response: { url_path: 'url' },
      },
    })).toThrow(/path must not contain/i);
  });

  it('rejects unknown/cross-operation template tokens, host tokens, and forbidden response paths', () => {
    expect(() => parseCustomHttpOptions({
      search: {
        method: 'POST',
        url: 'https://api.example.test/search',
        body: { u: '{{url}}' },
        response: { url_path: 'url' },
      },
    })).toThrow(/Unsupported template token/i);

    expect(() => parseCustomHttpOptions({
      fetch: {
        method: 'POST',
        url: 'https://api.example.test/fetch',
        body: { q: '{{query}}' },
        response: { content_path: 'content' },
      },
    })).toThrow(/Unsupported template token/i);

    expect(() => parseCustomHttpOptions({
      search: {
        method: 'GET',
        url: 'https://{{query}}.example.test/search',
        response: { url_path: 'url' },
      },
    })).toThrow(/protocol or host/i);

    expect(() => parseCustomHttpOptions({
      search: {
        method: 'GET',
        url: 'https://api.example.test/search',
        response: { results_path: 'data.__proto__.items', url_path: 'url' },
      },
    })).toThrow(/Forbidden path segment/i);

    expect(() => parseCustomHttpOptions({
      fetch: {
        method: 'POST',
        url: 'https://api.example.test/fetch',
        response_format: 'json',
      },
    })).toThrow(/content_path is required/i);
  });

  it('preserves explicit JSON null values inside body templates', () => {
    const parsed = parseCustomHttpOptions({
      search: {
        method: 'POST',
        url: 'https://api.example.test/search',
        body: { query: '{{query}}', cursor: null, flags: { active: true } },
        response: { url_path: 'url' },
      },
    });
    expect(parsed.search?.body).toEqual({ query: '{{query}}', cursor: null, flags: { active: true } });
    expect(customHttpOptionsSchema.safeParse(parsed).success).toBe(true);
  });
});

describe('custom-http registration & dynamic readiness', () => {
  it('registers in ProviderRegistry and realizes only configured operations', () => {
    const registry = new ProviderRegistry([], [customHttpRegistration]);
    const descriptor = registry.descriptor('custom-http');
    expect(descriptor?.provider_id).toBe('custom-http');
    expect(descriptor?.query_operations[0]?.built_in_async).toBe(false);
    expect(descriptor?.fetch_operations[0]?.execution_modes).toEqual(['sync']);

    const { transport } = mockTransport(() => ({ status: 200, body: [] }));
    const searchOnly = registry.create('custom.search', makeInstance({
      base_url: 'https://api.example.test/raw/84',
      options: {
        search: { method: 'POST', path: '/v1/search', response: { results_path: 'results', url_path: 'url' } },
      },
    }), { transports: { http: transport }, clock: () => new Date() });
    expect(searchOnly.query['search']).toBeDefined();
    expect(searchOnly.fetch['fetch']).toBeUndefined();

    const fetchOnly = registry.create('custom.fetch', makeInstance({
      fetch_base_url: 'https://api.example.test/raw/86',
      options: {
        fetch: { method: 'POST', response: { content_path: 'markdown' } },
      },
    }), { transports: { http: transport }, clock: () => new Date() });
    expect(fetchOnly.query['search']).toBeUndefined();
    expect(fetchOnly.fetch['fetch']).toBeDefined();
  });

  it('reports CREDENTIAL_NOT_CONFIGURED and ENDPOINT_NOT_CONFIGURED accurately', () => {
    const missingCredInstance = makeInstance({
      base_url: 'https://api.example.test',
      options: {
        auth: { mode: 'bearer' },
        search: { method: 'POST', path: '/search', response: { url_path: 'url' } },
      },
    });
    const noCredReadiness = customHttpReadiness(missingCredInstance, false);
    expect(noCredReadiness.ready).toBe(false);
    expect(noCredReadiness.credential_requirement).toBe('required');
    expect(noCredReadiness.issues).toContain('CREDENTIAL_NOT_CONFIGURED');
    expect(noCredReadiness.operations.search.issues).toContain('CREDENTIAL_NOT_CONFIGURED');

    const registry = new ProviderRegistry([], [customHttpRegistration]);
    const { transport } = mockTransport(() => ({ status: 200, body: [] }));
    const ports = registry.create('custom.auth', missingCredInstance, {
      transports: { http: transport },
      clock: () => new Date(),
    });
    expect(ports.query['search']).toBeUndefined();
    expect(ports.fetch['fetch']).toBeUndefined();

    const missingEndpointInstance = makeInstance({
      options: {
        search: { method: 'GET', path: '/v1/search', response: { url_path: 'url' } },
      },
    });
    const noEndpointReadiness = customHttpReadiness(missingEndpointInstance, false);
    expect(noEndpointReadiness.ready).toBe(false);
    expect(noEndpointReadiness.issues).toContain('ENDPOINT_NOT_CONFIGURED');
    expect(noEndpointReadiness.operations.search.issues).toContain('ENDPOINT_NOT_CONFIGURED');
  });
});

describe('custom-http template interpolation & deterministic extractPath', () => {
  it('interpolates JSON AST safely (numeric limit, omitted freshness, JSON injection safe, null preserved)', async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: {
        data: {
          results: [
            { link: 'https://docs.example.com/a', title: 'Doc A', body_text: 'Fallback body snippet' },
          ],
        },
      },
    }));

    const options = parseCustomHttpOptions({
      auth: { mode: 'header', header_name: 'X-API-Key' },
      headers: { 'X-Client': 'nb-search-test' },
      search: {
        method: 'POST',
        path: '/v1/search',
        freshness_map: { pd: 'day', pw: 'week' },
        body: {
          query: '{{query}}',
          max_results: '{{limit}}',
          time_range: '{{freshness}}',
          cursor: null,
          options: { strict: true, count_label: 'top-{{limit}}' },
        },
        response: {
          results_path: 'data.results',
          url_path: ['url', 'link'],
          title_path: 'title',
          snippet_path: 'snippet',
          content_path: 'body_text',
        },
      },
    });

    const provider = new CustomHttpSearchProvider({
      options,
      baseUrl: 'https://axon.example.test/raw/84',
      apiKey: 'secret-k1',
      transport,
    });

    const injectionQuery = 'hello "world" \\ }, {"injected": true}';
    const resultsNoFreshness = await provider.search(makeSearchRequest({ query: injectionQuery, limit: 7 }));
    expect(resultsNoFreshness).toEqual([
      { title: 'Doc A', url: 'https://docs.example.com/a', snippet: 'Fallback body snippet' },
    ]);
    expect(requests[0]?.url).toBe('https://axon.example.test/raw/84/v1/search');
    expect(requests[0]?.redirect).toBe('manual');
    expect(requests[0]?.headers?.['X-API-Key']).toBe('secret-k1');
    expect(requests[0]?.body).toEqual({
      query: injectionQuery,
      max_results: 7,
      cursor: null,
      options: { strict: true, count_label: 'top-7' },
    });
    expect(Object.hasOwn(requests[0]?.body as Record<string, unknown>, 'time_range')).toBe(false);

    await provider.search(makeSearchRequest({ query: 'rust', limit: 3, freshness: 'pw' }));
    expect((requests[1]?.body as Record<string, unknown>)['time_range']).toBe('week');
  });

  it('builds GET query params safely, omits unset freshness, and rejects compound unset freshness', async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: [{ url: '/articles/1', title: 'Article 1', desc: 'Summary' }],
    }));

    const options = parseCustomHttpOptions({
      search: {
        method: 'GET',
        query: { q: '{{query}}', n: '{{limit}}', period: '{{freshness}}', safe: true },
        freshness_map: { pm: '30d' },
        response: {
          url_path: 'url',
          title_path: 'title',
          snippet_path: ['snippet', 'desc'],
          url_prefix: 'https://news.example.com/portal',
        },
      },
    });

    const provider = new CustomHttpSearchProvider({
      options,
      baseUrl: 'https://axon.example.test/raw/85',
      transport,
    });

    const res1 = await provider.search(makeSearchRequest({ query: 'a&b=c', limit: 4 }));
    expect(res1).toEqual([{ title: 'Article 1', url: 'https://news.example.com/portal/articles/1', snippet: 'Summary' }]);
    const sentUrl1 = new URL(requests[0]!.url);
    expect(sentUrl1.pathname).toBe('/raw/85');
    expect(sentUrl1.searchParams.get('q')).toBe('a&b=c');
    expect(sentUrl1.searchParams.get('n')).toBe('4');
    expect(sentUrl1.searchParams.get('safe')).toBe('true');
    expect(sentUrl1.searchParams.has('period')).toBe(false);

    await provider.search(makeSearchRequest({ query: 'news', limit: 2, freshness: 'pm' }));
    const sentUrl2 = new URL(requests[1]!.url);
    expect(sentUrl2.searchParams.get('period')).toBe('30d');

    const compoundProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: {
          method: 'GET',
          url: 'https://api.example.test/search',
          query: { filter: 'after:{{freshness}}' },
          response: { url_path: 'url' },
        },
      }),
      transport,
    });
    await expect(compoundProvider.search(makeSearchRequest({ freshness: undefined }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('encodes path parameters and blocks path traversal while allowing fetch /{{url}}', async () => {
    const { transport, requests } = mockTransport(() => ({ status: 200, body: [] }));
    const searchProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: {
          method: 'GET',
          path: '/items/{{query}}',
          response: { url_path: 'url' },
        },
      }),
      baseUrl: 'https://api.example.test/v1',
      transport,
    });

    await searchProvider.search(makeSearchRequest({ query: 'hello world' }));
    expect(requests[0]?.url).toBe('https://api.example.test/v1/items/hello%20world');

    await expect(searchProvider.search(makeSearchRequest({ query: '..' }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(searchProvider.search(makeSearchRequest({ query: '../admin' }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });

    const { transport: fetchTransport, requests: fetchRequests } = mockTransport(() => ({
      status: 200,
      body: '# Reader Page\n\nClean content.',
      headers: { 'content-type': 'text/markdown' },
    }));
    const fetchProvider = new CustomHttpFetchProvider({
      options: parseCustomHttpOptions({
        fetch: {
          method: 'GET',
          path: '/read/{{url}}',
          response_format: 'text',
        },
      }),
      baseUrl: 'https://reader.example.test',
      transport: fetchTransport,
    });
    const doc = await fetchProvider.fetch(makeFetchRequest());
    expect(fetchRequests[0]?.url).toBe('https://reader.example.test/read/https%3A%2F%2Fdocs.example.com%2Fguide%2Fintro');
    expect(doc.content).toContain('Reader Page');
  });

  it('extractPath is strictly non-recursive, uses Object.hasOwn, and supports fallback arrays', () => {
    const payload = {
      nested: { url: 'https://wrong-nested.example.com' },
      items: [
        { meta: { title: 'First Item' }, empty: '   ', num: 42, fallback: 'Used' },
      ],
    };
    expect(extractPath(payload, 'url')).toBeUndefined();
    expect(extractPath(payload, 'toString')).toBeUndefined();
    expect(extractPath(payload, 'items[0].meta.title')).toBe('First Item');
    expect(extractPath(payload, '$.items[0].meta.title')).toBe('First Item');
    expect(extractPath(payload, ['items[0].empty', 'items[0].num', 'items[0].fallback'], (v) => typeof v === 'string' && v.trim() !== '')).toBe('Used');
    expect(extractPath([1, 2, 3], '$')).toEqual([1, 2, 3]);
    expect(() => extractPath(payload, 'items[0].__proto__')).toThrow(NbSearchError);
    expect(() => extractPath(payload, 'constructor.prototype')).toThrow(NbSearchError);
  });

  it('treats empty array as empty results and non-array results_path as malformed', async () => {
    const emptyMock = mockTransport(() => ({ status: 200, body: { results: [] } }));
    const providerEmpty = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: { method: 'GET', url: 'https://api.example.test/search', response: { results_path: 'results', url_path: 'url' } },
      }),
      transport: emptyMock.transport,
    });
    expect(await providerEmpty.search(makeSearchRequest())).toEqual([]);

    const malformedMock = mockTransport(() => ({ status: 200, body: { results: { not: 'array' } } }));
    const providerMalformed = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: { method: 'GET', url: 'https://api.example.test/search', response: { results_path: 'results', url_path: 'url' } },
      }),
      transport: malformedMock.transport,
    });
    await expect(providerMalformed.search(makeSearchRequest())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
    });
  });

  it('filters out non-public or javascript URLs when resolving search results', async () => {
    const { transport } = mockTransport(() => ({
      status: 200,
      body: [
        { url: 'https://public.example.com/ok', title: 'OK' },
        { url: 'http://127.0.0.1/internal', title: 'Loopback' },
        { url: 'http://localhost:8080/admin', title: 'Localhost' },
        { url: 'javascript:alert(1)', title: 'XSS' },
        { url: '//evil.example.com/hijack', title: 'SchemeRelative' },
        { url: '/valid/path', title: 'Relative' },
      ],
    }));

    const provider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: {
          method: 'GET',
          url: 'https://api.example.test/search',
          response: { url_path: 'url', title_path: 'title', url_prefix: 'https://public.example.com' },
        },
      }),
      transport,
    });

    const results = await provider.search(makeSearchRequest({ limit: 10 }));
    expect(results).toEqual([
      { title: 'OK', url: 'https://public.example.com/ok' },
      { title: 'Relative', url: 'https://public.example.com/valid/path' },
    ]);
  });

  it('supports PUT method with JSON body and uppercase/explicit-port URLs with query templates', async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: { rows: [{ link: 'https://example.com/put-ok', heading: 'PUT OK' }] },
    }));

    const provider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: {
          method: 'PUT',
          url: 'https://API.Example.test:443/v2/query?tag=web&q={{query}}',
          body: { size: '{{limit}}', meta: null },
          response: { results_path: 'rows', url_path: 'link', title_path: 'heading' },
        },
      }),
      transport,
    });

    const results = await provider.search(makeSearchRequest({ query: 'hello', limit: 3 }));
    expect(results).toEqual([{ title: 'PUT OK', url: 'https://example.com/put-ok' }]);
    expect(requests[0]?.method).toBe('PUT');
    expect(requests[0]?.url).toBe('https://api.example.test/v2/query?tag=web&q=hello');
    expect(requests[0]?.body).toEqual({ size: 3, meta: null });
  });

  it('decodes literal percent-encoding in URL query templates without double-encoding and checks sparse arrays with Object.hasOwn', async () => {
    const { transport, requests } = mockTransport(() => ({ status: 200, body: [] }));
    const provider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: {
          method: 'GET',
          url: 'https://api.example.test/search/?q=static%20{{query}}',
          response: { url_path: 'url' },
        },
      }),
      transport,
    });
    await provider.search(makeSearchRequest({ query: 'sample words' }));
    const sent = new URL(requests[0]!.url);
    expect(sent.pathname).toBe('/search/');
    expect(sent.searchParams.get('q')).toBe('static sample words');

    const sparse = new Array<string>(3);
    sparse[2] = 'present';
    expect(extractPath(sparse, '$[0]')).toBeUndefined();
    expect(extractPath(sparse, '$[2]')).toBe('present');
  });

  it('serializes JSON string root templates as valid JSON on the wire', async () => {
    let rawBody = '';
    const localUrl = await startLocalJsonServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        rawBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ url: 'https://example.com/json-root', title: 'Root String OK' }]));
      });
    });

    const provider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        allow_private_network: true,
        search: {
          method: 'POST',
          path: '/search',
          body: '{{query}}',
          response: { url_path: 'url', title_path: 'title' },
        },
      }),
      baseUrl: localUrl,
      transport: new FetchJsonTransport(),
    });

    const results = await provider.search(makeSearchRequest({ query: 'sample "quoted" words' }));
    expect(results).toEqual([{ title: 'Root String OK', url: 'https://example.com/json-root' }]);
    expect(JSON.parse(rawBody)).toBe('sample "quoted" words');
  });
});

describe('custom-http fetch response conversion, error_path, and final_url safety', () => {
  it('converts HTML to markdown/text, handles error_path, and never leaks query-auth URL in final_url', async () => {
    const apiKey = 'secret+key/123=';
    const { transport } = mockTransport(() => ({
      status: 200,
      body: {
        error: null,
        results: [{
          html: '<html><head><title>Guide Page</title></head><body><article><h1>Hello World</h1><p>This is a <strong>real</strong> article body for conversion testing with enough content.</p></article></body></html>',
          final_url: `https://api.example.test/fetch?token=${encodeURIComponent(apiKey)}`,
          content_type: 'text/html; charset=utf-8',
        }],
      },
    }));

    const options = parseCustomHttpOptions({
      auth: { mode: 'query', query_param: 'token' },
      fetch: {
        method: 'POST',
        url: 'https://api.example.test/fetch',
        body: { target: '{{url}}', format: '{{representation}}' },
        response: {
          content_path: ['results[0].markdown', 'results[0].html'],
          final_url_path: 'results[0].final_url',
          content_type_path: 'results[0].content_type',
          error_path: 'error',
        },
      },
    });

    const provider = new CustomHttpFetchProvider({ options, apiKey, transport });
    const mdDoc = await provider.fetch(makeFetchRequest({ representation: 'markdown' }));
    expect(mdDoc.representation).toBe('markdown');
    expect(mdDoc.content).toContain('Hello World');
    expect(mdDoc.title).toBe('Guide Page');
    expect(mdDoc.final_url).toBe('https://docs.example.com/guide/intro');
    expect(mdDoc.final_url).not.toContain('secret');

    const textDoc = await provider.fetch(makeFetchRequest({ representation: 'text' }));
    expect(textDoc.representation).toBe('text');
    expect(textDoc.content_type).toBe('text/plain');
    expect(textDoc.content).toContain('Hello World');
    expect(textDoc.content).not.toContain('<strong>');
  });

  it('converts markdown to plain text when text representation is requested and fails on error_path hit', async () => {
    const okMock = mockTransport(() => ({
      status: 200,
      body: { data: { markdown: '# Heading\n\n**Bold** [Link](https://example.com)', title: 'MD Doc' } },
    }));
    const provider = new CustomHttpFetchProvider({
      options: parseCustomHttpOptions({
        fetch: {
          method: 'POST',
          url: 'https://api.example.test/fetch',
          body: { url: '{{url}}' },
          response: { content_path: 'data.markdown', title_path: 'data.title', error_path: 'error' },
        },
      }),
      transport: okMock.transport,
    });
    const textDoc = await provider.fetch(makeFetchRequest({ representation: 'text', max_content_chars: 25 }));
    expect(textDoc.content).not.toContain('# Heading');
    expect(textDoc.content).not.toContain('**Bold**');
    expect(textDoc.truncated).toBe(true);
    expect(textDoc.warnings.some((w) => w.code === 'FETCH_CONTENT_CHARS_LIMIT')).toBe(true);

    const errMock = mockTransport(() => ({
      status: 200,
      body: { error: 'upstream blocked target', data: { markdown: 'ignored' } },
    }));
    const errProvider = new CustomHttpFetchProvider({
      options: parseCustomHttpOptions({
        fetch: {
          method: 'POST',
          url: 'https://api.example.test/fetch',
          body: { url: '{{url}}' },
          response: { content_path: 'data.markdown', error_path: 'error' },
        },
      }),
      transport: errMock.transport,
    });
    await expect(errProvider.fetch(makeFetchRequest())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
    });
  });
});

describe('custom-http SSRF protection, redirects, KeyScheduler rotation, and redaction', () => {
  it('blocks private/loopback endpoints by default via real guardedFetch and allows them only with allow_private_network=true', async () => {
    const localUrl = await startLocalJsonServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ url: 'https://example.com/local-ok', title: 'Local OK' }] }));
    });

    const blockedProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        search: { method: 'GET', path: '/search', response: { results_path: 'items', url_path: 'url', title_path: 'title' } },
      }),
      baseUrl: localUrl,
      transport: new FetchJsonTransport(),
    });
    await expect(blockedProvider.search(makeSearchRequest())).rejects.toMatchObject({
      code: 'FETCH_BLOCKED',
      retryable: false,
    });

    // Directly test GuardedHttpTransport against real loopback server
    const guarded = createGuardedHttpTransport({ env: {} });
    await expect(guarded.send({
      url: `${localUrl}/search`,
      method: 'GET',
      response_type: 'json',
      redirect: 'manual',
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      code: 'FETCH_BLOCKED',
      retryable: false,
    });

    const allowedProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        allow_private_network: true,
        search: { method: 'GET', path: '/search', response: { results_path: 'items', url_path: 'url', title_path: 'title' } },
      }),
      baseUrl: localUrl,
      transport: new FetchJsonTransport(),
    });
    const results = await allowedProvider.search(makeSearchRequest());
    expect(results).toEqual([{ title: 'Local OK', url: 'https://example.com/local-ok' }]);
  });

  it('rejects 3xx redirects when follow_redirects is false and blocks redirect-to-private in GuardedHttpTransport', async () => {
    const { transport } = mockTransport(() => ({
      status: 302,
      body: {},
      headers: { location: 'https://other.example.test/steal' },
    }));
    const provider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        auth: { mode: 'bearer' },
        search: { method: 'GET', url: 'https://api.example.test/search', response: { url_path: 'url' } },
      }),
      apiKey: 'secret-bearer-token',
      transport,
    });
    await expect(provider.search(makeSearchRequest())).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
    });

    // GuardedHttpTransport with followRedirects=true blocks redirect to private IP
    const redirectTransport = new GuardedHttpTransport({
      dispatcher: null,
      fetch: async () => new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/secret' },
      }),
    });
    await expect(redirectTransport.send({
      url: 'https://1.1.1.1/start',
      method: 'GET',
      redirect: 'follow',
      response_type: 'json',
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      code: 'FETCH_BLOCKED',
      retryable: false,
    });

    // GuardedHttpTransport with followRedirects=true follows safe public hops and caps maxRedirects
    let hops = 0;
    const publicRedirectTransport = new GuardedHttpTransport({
      dispatcher: null,
      maxRedirects: 2,
      fetch: async (input) => {
        hops += 1;
        const urlStr = String(input);
        if (urlStr.endsWith('/hop1')) {
          return new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/final' } });
        }
        return new Response(JSON.stringify([{ url: 'https://example.com/after-redirect', title: 'Redirected' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const unauthFollowProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions({
        auth: { mode: 'none' },
        follow_redirects: true,
        search: { method: 'GET', url: 'https://1.1.1.1/hop1', response: { url_path: 'url', title_path: 'title' } },
      }),
      transport: publicRedirectTransport,
    });
    expect(await unauthFollowProvider.search(makeSearchRequest())).toEqual([
      { title: 'Redirected', url: 'https://example.com/after-redirect' },
    ]);
    expect(hops).toBe(2);

    const loopTransport = new GuardedHttpTransport({
      dispatcher: null,
      maxRedirects: 1,
      fetch: async () => new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/loop' } }),
    });
    await expect(loopTransport.send({
      url: 'https://1.1.1.1/loop',
      method: 'GET',
      redirect: 'follow',
      response_type: 'json',
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
    });
  });

  it('rotates custom header auth with prefix via KeyScheduler and preserves text/plain passthrough in fetch', async () => {
    const seenAuth: string[] = [];
    const { transport } = mockTransport((request) => {
      const header = request.headers?.['X-Custom-Auth'] ?? '';
      seenAuth.push(header);
      if (header === 'Token first-key') {
        return { status: 401, body: { error: 'invalid' } };
      }
      return {
        status: 200,
        body: '<p>Literal plain text with_underscores</p>',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      };
    });

    const instance = makeInstance({
      credential_slot_id: 'custom.slot',
      key_strategy: 'priority',
      options: {
        auth: { mode: 'header', header_name: 'X-Custom-Auth', header_prefix: 'Token ' },
        fetch: { method: 'GET', url: 'https://api.example.test/raw', query: { u: '{{url}}' }, response_format: 'text' },
      },
    });
    const scheduler = new KeyScheduler(
      'custom.header',
      instance,
      makeCredential('first-key', ['first-key', 'second-key']),
      transport,
    );
    const provider = new CustomHttpFetchProvider({
      options: parseCustomHttpOptions(instance.options),
      apiKey: 'first-key',
      transport: scheduler,
    });

    const doc = await provider.fetch(makeFetchRequest({ representation: 'markdown' }));
    expect(seenAuth).toEqual(['Token first-key', 'Token second-key']);
    expect(doc.content_type).toBe('text/plain');
    expect(doc.content).toBe('<p>Literal plain text with_underscores</p>');
  });

  it('combines KeyScheduler over GuardedHttpTransport, strips rotated query-auth from final_url, and honors fetch max_redirects & abort signal', async () => {
    // 1. KeyScheduler wrapping GuardedHttpTransport blocks loopback SSRF even with credentials
    const localUrl = await startLocalJsonServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([]));
    });
    const guardedInstance = makeInstance({
      credential_slot_id: 'custom.slot',
      base_url: localUrl,
      options: {
        auth: { mode: 'bearer' },
        search: { method: 'GET', path: '/search', response: { url_path: 'url' } },
      },
    });
    const guardedScheduler = new KeyScheduler(
      'custom.guarded',
      guardedInstance,
      makeCredential('k1', ['k1', 'k2']),
      createGuardedHttpTransport({ env: {} }),
    );
    const guardedProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions(guardedInstance.options),
      baseUrl: localUrl,
      apiKey: 'k1',
      apiKeys: ['k1', 'k2'],
      transport: guardedScheduler,
    });
    await expect(guardedProvider.search(makeSearchRequest())).rejects.toMatchObject({
      code: 'FETCH_BLOCKED',
      retryable: false,
    });

    // 2. Rotated key echoed in final_url is never returned in FetchProviderResult.final_url
    const rotatedFetchMock = mockTransport((request) => {
      const u = new URL(request.url);
      if (u.searchParams.get('api_key') === 'k1') {
        return { status: 429, body: {} };
      }
      return {
        status: 200,
        body: { content: 'Rotated fetch body', final_url: request.url },
      };
    });
    const fetchInstance = makeInstance({
      credential_slot_id: 'custom.slot',
      key_strategy: 'priority',
      options: {
        auth: { mode: 'query', query_param: 'api_key' },
        fetch: {
          method: 'GET',
          url: 'https://api.example.test/fetch',
          query: { target: '{{url}}' },
          response: { content_path: 'content', final_url_path: 'final_url' },
        },
      },
    });
    const fetchScheduler = new KeyScheduler(
      'custom.fetch-rot',
      fetchInstance,
      makeCredential('k1', ['k1', 'k2-rotated-secret']),
      rotatedFetchMock.transport,
    );
    const fetchProvider = new CustomHttpFetchProvider({
      options: parseCustomHttpOptions(fetchInstance.options),
      apiKey: 'k1',
      apiKeys: ['k1', 'k2-rotated-secret'],
      transport: fetchScheduler,
    });
    const doc = await fetchProvider.fetch(makeFetchRequest());
    expect(doc.final_url).toBe('https://docs.example.com/guide/intro');
    expect(doc.final_url).not.toContain('k2-rotated-secret');
    expect(doc.final_url).not.toContain('api_key');

    // 3. Fetch request.max_redirects === 0 overrides follow_redirects=true
    const redirectTransport = new GuardedHttpTransport({
      dispatcher: null,
      fetch: async () => new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/next' } }),
    });
    const zeroRedirectFetch = new CustomHttpFetchProvider({
      options: parseCustomHttpOptions({
        auth: { mode: 'none' },
        follow_redirects: true,
        fetch: { method: 'GET', url: 'https://1.1.1.1/start', response_format: 'text' },
      }),
      transport: redirectTransport,
    });
    await expect(zeroRedirectFetch.fetch(makeFetchRequest({ max_redirects: 0 }))).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
    });

    // 4. GuardedHttpTransport aborts body streaming when signal fires after response headers arrive
    const controller = new AbortController();
    const slowBodyTransport = new GuardedHttpTransport({
      dispatcher: null,
      fetch: async () => new Response(new ReadableStream({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode('partial '));
          setTimeout(() => controller.abort(new Error('caller cancelled')), 20);
        },
      }), { status: 200, headers: { 'content-type': 'text/plain' } }),
    });
    await expect(slowBodyTransport.send({
      url: 'https://1.1.1.1/stream',
      method: 'GET',
      response_type: 'text',
      redirect: 'manual',
      signal: controller.signal,
    })).rejects.toThrow(/caller cancelled/i);
  });

  it('rotates multiple keys via KeyScheduler for query auth and redacts encoded secrets from errors', async () => {
    const key1 = 'k1+alpha/beta=';
    const key2 = 'k2+gamma/delta=';
    const seenKeys: string[] = [];

    const { transport } = mockTransport((request) => {
      const url = new URL(request.url);
      const token = url.searchParams.get('api_key') ?? '';
      seenKeys.push(token);
      if (token === key1) {
        return { status: 429, body: { message: 'rate limited' }, headers: { 'retry-after': '60' } };
      }
      return { status: 200, body: [{ url: 'https://example.com/rotated', title: 'Rotated' }] };
    });

    const instance = makeInstance({
      credential_slot_id: 'custom.slot',
      key_strategy: 'priority',
      options: {
        auth: { mode: 'query', query_param: 'api_key' },
        search: { method: 'GET', url: 'https://api.example.test/search', response: { url_path: 'url', title_path: 'title' } },
      },
    });
    const scheduler = new KeyScheduler('custom.default', instance, makeCredential(key1, [key1, key2]), transport);
    const provider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions(instance.options),
      apiKey: key1,
      transport: scheduler,
    });

    const results = await provider.search(makeSearchRequest());
    expect(results).toEqual([{ title: 'Rotated', url: 'https://example.com/rotated' }]);
    expect(seenKeys).toEqual([key1, key2]);

    // Verify redaction of encoded query key in thrown NbSearchError
    const leakTransport = mockTransport(() => {
      throw new NbSearchError(
        'PROVIDER_UNAVAILABLE',
        `Upstream failed at https://api.example.test/search?api_key=${encodeURIComponent(key1)} with raw=${key1}`,
        false,
        'custom-http',
      );
    });
    const leakyProvider = new CustomHttpSearchProvider({
      options: parseCustomHttpOptions(instance.options),
      apiKey: key1,
      transport: leakTransport.transport,
    });
    try {
      await leakyProvider.search(makeSearchRequest());
      expect.unreachable('expected error');
    } catch (error) {
      expect(error).toBeInstanceOf(NbSearchError);
      const msg = (error as NbSearchError).message;
      expect(msg).not.toContain(key1);
      expect(msg).not.toContain(encodeURIComponent(key1));
    }
  });
});

describe('PROVIDER_METADATA_CATALOG & listProviderMetadata', () => {
  const EXPECTED_PROVIDER_IDS = [
    // Original 19
    'direct-http', 'wayback', 'browser-render', 'jina-reader', 'exa', 'tavily', 'firecrawl',
    'brave', 'context7', 'zhipu', 'zhihu', 'github', 'duckduckgo', 'parallel', 'searxng',
    'openai-compatible', 'grok', 'grok-multi-agent', 'script',
    // Batch 1 (2)
    'keenable', 'tinyfish',
    // Batch 2A (12)
    'perplexity', 'octen', 'serper', 'nimble', 'you', 'linkup', 'deepseek', 'valyu',
    'kagi', 'bocha', 'hackernews', 'wikipedia',
    // Custom (1)
    'custom-http',
  ] as const;

  it('covers all 34 built-in providers with unique IDs and accurate endpoints/auth metadata', () => {
    expect(PROVIDER_METADATA_CATALOG).toHaveLength(34);
    const ids = PROVIDER_METADATA_CATALOG.map((entry) => entry.provider_id);
    expect(new Set(ids).size).toBe(34);
    for (const expectedId of EXPECTED_PROVIDER_IDS) {
      expect(ids).toContain(expectedId);
    }

    const tinyfish = getProviderMetadata('tinyfish');
    expect(tinyfish?.supports_split_base_urls).toBe(true);
    expect(tinyfish?.default_search_base_url).toBe('https://api.search.tinyfish.ai');
    expect(tinyfish?.default_fetch_base_url).toBe('https://api.fetch.tinyfish.ai');
    expect(tinyfish?.native_auth).toBe('x-api-key');

    const serper = getProviderMetadata('serper');
    expect(serper?.supports_split_base_urls).toBe(true);
    expect(serper?.default_search_base_url).toBe('https://google.serper.dev');
    expect(serper?.default_fetch_base_url).toBe('https://scrape.serper.dev');

    const you = getProviderMetadata('you');
    expect(you?.default_search_base_url).toBe('https://ydc-index.io');
    expect(you?.default_fetch_base_url).toBe('https://ydc-index.io');

    const brave = getProviderMetadata('brave');
    expect(brave?.native_auth).toBe('x-subscription-token');
    expect(brave?.supported_auth_modes).toEqual(['auto', 'x-api-key', 'bearer']);

    const kagi = getProviderMetadata('kagi');
    expect(kagi?.default_search_base_url).toBe('https://kagi.com/api/v1');
    expect(kagi?.native_auth).toBe('bearer');

    const customHttp = getProviderMetadata('custom-http');
    expect(customHttp?.category).toBe('custom');
    expect(customHttp?.native_auth).toBe('custom');
    expect(customHttp?.option_json_schema).toBeDefined();
    expect(JSON.stringify(customHttp?.option_json_schema)).toContain('allow_private_network');
  });

  it('returns an isolated clone from listProviderMetadata without allowing catalog mutation', () => {
    expect(Object.isFrozen(PROVIDER_METADATA_CATALOG)).toBe(true);
    const list = listProviderMetadata();
    expect(list).toHaveLength(34);
    list[0]!.display_name = 'Mutated';
    expect(PROVIDER_METADATA_CATALOG[0]?.display_name).not.toBe('Mutated');
  });
});
