import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import * as rootApi from '../src/index.ts';
import * as contractsApi from '../src/contracts.ts';
import { createRuntimeComposition } from '../src/app.ts';
import { cliDoctor, loadCliConnection } from '../src/cli-config.ts';
import { loadConfiguration } from '../src/config.ts';
import { defaultConfiguration, resolveCapturedConfiguration, resolveConfiguration } from '../src/config-sources.ts';
import { listBuiltInLaneGuidance } from '../src/lane-guidance.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../src/transport.ts';

const tempDirs: string[] = [];
const activeServers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class SequenceTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  private index = 0;
  constructor(private readonly responses: ReadonlyArray<HttpResponse<unknown>>) {}

  async send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
    this.requests.push(request);
    const next = this.responses[this.index] ?? this.responses[this.responses.length - 1];
    this.index += 1;
    if (next === undefined) throw new Error('SequenceTransport exhausted');
    return next as HttpResponse<T>;
  }
}

describe('Batch 3 integration: 34-provider catalog, metadata & capabilities hygiene', () => {
  it('aligns PROVIDER_METADATA_CATALOG 1:1 with builtInProviderRegistrations (34 providers)', () => {
    const builtInIds = rootApi.builtInProviderRegistrations().map((r) => r.descriptor.provider_id).sort();
    const metadataIds = rootApi.PROVIDER_METADATA_CATALOG.map((m) => m.provider_id).sort();
    expect(builtInIds).toHaveLength(34);
    expect(metadataIds).toEqual(builtInIds);
    expect(contractsApi.listProviderMetadata().map((m) => m.provider_id).sort()).toEqual(builtInIds);
    expect(contractsApi.getProviderMetadata('custom-http')?.category).toBe('custom');
    expect(contractsApi.getProviderMetadata('perplexity')?.native_auth).toBe('bearer');
    expect(typeof contractsApi.getCustomHttpOptionsJsonSchema()).toBe('object');
    expect(contractsApi.customHttpOptionsSchema).toBe(rootApi.customHttpOptionsSchema);
  });

  it('classifies all 55 default lanes with zero unclassified entries and clean compact capabilities', async () => {
    const config = defaultConfiguration('.');
    expect(Object.keys(config.lanes)).toHaveLength(55);
    const guidance = listBuiltInLaneGuidance();
    expect(guidance.lanes).toHaveLength(55);
    expect(guidance.lanes.filter((entry) => entry.group === 'unclassified')).toEqual([]);

    const home = await makeTempHome('nb-search-b3-caps-');
    const runtime = rootApi.createNbSearchRuntime({ env: { NB_SEARCH_HOME: home } });
    const caps = await runtime.capabilities();
    const serialized = JSON.stringify(caps);
    const byteLength = Buffer.byteLength(serialized, 'utf8');

    expect(caps.providers.descriptors).toHaveLength(34);
    expect(caps.search.default_lane).toBe('duckduckgo.search');
    expect(serialized).not.toMatch(/"answer"|"deep"|"healthy"|heartbeat|retry|persistence|canonical_path|provenance/);
    expect(serialized).not.toContain('"$schema"');
    expect(byteLength).toBeGreaterThan(2_000);
    expect(byteLength).toBeLessThan(128_000);
  });
});

describe('Batch 3 integration: custom-http runtime transport, readiness & mergeValue', () => {
  it('blocks loopback SSRF by default via GuardedHttpTransport even under KeyScheduler, and permits when allow_private_network is true', async () => {
    let hits = 0;
    const seenAuth: Array<string | undefined> = [];
    const server = await startLocalServer((req, res) => {
      hits += 1;
      seenAuth.push(req.headers.authorization);
      if (req.url?.startsWith('/search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          items: [{ title: 'Local Hit', link: 'https://example.org/local', desc: 'Private search snippet' }],
        }));
        return;
      }
      if (req.url?.startsWith('/fetch')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          title: 'Private Page',
          markdown: '# Local Fetch Content',
        }));
        return;
      }
      if (req.url?.startsWith('/hop')) {
        const current = Number(new URL(req.url, 'http://127.0.0.1').searchParams.get('n') ?? '0');
        res.writeHead(302, { location: `/hop?n=${String(current + 1)}` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const home = await makeTempHome('nb-search-b3-ssrf-');
    const baseConfig = {
      credential_slots: {
        'custom.slot': { provider_id: 'custom-http', env: 'CUSTOM_TEST_KEY' },
      },
      provider_instances: {
        'custom.local': {
          provider_id: 'custom-http',
          enabled: true,
          credential_slot_id: 'custom.slot',
          base_url: server.url,
          options: {
            auth: { mode: 'bearer' },
            search: {
              method: 'GET',
              path: '/search',
              query: { q: '{{query}}' },
              response: {
                results_path: 'items',
                title_path: 'title',
                url_path: 'link',
                snippet_path: 'desc',
              },
            },
            fetch: {
              method: 'GET',
              path: '/fetch',
              query: { url: '{{url}}' },
              response: {
                content_path: 'markdown',
                title_path: 'title',
              },
            },
          },
        },
      },
      lanes: {
        'custom.search': { provider_instance_id: 'custom.local', operation_id: 'search', latency: 'fast' as const, cost: 'free' as const },
        'custom.fetch': { provider_instance_id: 'custom.local', operation_id: 'fetch', latency: 'fast' as const, cost: 'free' as const },
      },
    };

    // Default allow_private_network=false MUST block loopback BEFORE hitting the server
    const blockedRuntime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home, CUSTOM_TEST_KEY: 'secret-token-1' },
      config: baseConfig,
    });
    const blocked = await blockedRuntime.search({ action: 'run', query: 'ssrf probe', lane: 'custom.search' });
    expect(blocked.action === 'run' && blocked.execution === 'sync' && blocked.status).toBe('failed');
    expect(hits).toBe(0);

    // Enabling allow_private_network=true reaches local server with KeyScheduler auth header
    const allowedRuntime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home, CUSTOM_TEST_KEY: 'secret-token-1' },
      config: baseConfig,
      overrides: {
        provider_instances: {
          'custom.local': { options: { allow_private_network: true } },
        },
      },
    });
    const searchRes = await allowedRuntime.search({ action: 'run', query: 'hello', lane: 'custom.search' });
    expect(searchRes).toMatchObject({
      status: 'succeeded',
      output: {
        results: [{ title: 'Local Hit', url: 'https://example.org/local', snippet: 'Private search snippet' }],
      },
    });
    const fetchRes = await allowedRuntime.fetch({ url: 'https://example.org/doc', pipeline: 'custom.fetch' });
    expect(fetchRes).toMatchObject({
      status: 'succeeded',
      documents: [{ content: '# Local Fetch Content', title: 'Private Page' }],
    });
    expect(seenAuth).toEqual(['Bearer secret-token-1', 'Bearer secret-token-1']);

    // Bounded redirect enforcement on FetchJsonTransport when allow_private_network=true && follow_redirects=true
    const redirectRuntime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home },
      config: {
        provider_instances: {
          'custom.redir': {
            provider_id: 'custom-http',
            enabled: true,
            base_url: server.url,
            options: {
              auth: { mode: 'none' },
              allow_private_network: true,
              follow_redirects: true,
              fetch: {
                method: 'GET',
                path: '/hop',
                query: { n: '0' },
                response_format: 'text',
              },
            },
          },
        },
        lanes: {
          'custom.redir.fetch': { provider_instance_id: 'custom.redir', operation_id: 'fetch', latency: 'fast', cost: 'free' },
        },
        execution: { fetch: { max_redirects: 2 } },
      },
    });
    const hitsBefore = hits;
    const redirRes = await redirectRuntime.fetch({ url: 'https://example.org/redir', pipeline: 'custom.redir.fetch' });
    expect(redirRes.action === 'run' && redirRes.execution === 'sync' && redirRes.status).toBe('failed');
    // 1 initial request + 2 allowed redirects = 3 hits (stops before hop 3)
    expect(hits - hitsBefore).toBe(3);
  });

  it('reports dynamic custom-http readiness issues in capabilities', async () => {
    const home = await makeTempHome('nb-search-b3-ready-');
    const runtime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home },
      config: {
        credential_slots: {
          'c.auth.slot': { provider_id: 'custom-http', env: 'MISSING_CUSTOM_KEY' },
        },
        provider_instances: {
          'c.missing-cred': {
            provider_id: 'custom-http',
            enabled: true,
            credential_slot_id: 'c.auth.slot',
            options: {
              auth: { mode: 'bearer' },
              search: {
                method: 'GET',
                url: 'https://api.example.test/search',
                response: { results_path: 'items', title_path: 't', url_path: 'u' },
              },
            },
          },
          'c.missing-endpoint': {
            provider_id: 'custom-http',
            enabled: true,
            options: {
              auth: { mode: 'none' },
              search: {
                method: 'GET',
                path: '/search',
                response: { results_path: 'items', title_path: 't', url_path: 'u' },
              },
            },
          },
          'c.search-only': {
            provider_id: 'custom-http',
            enabled: true,
            options: {
              auth: { mode: 'none' },
              search: {
                method: 'GET',
                url: 'https://api.example.test/search',
                response: { results_path: 'items', title_path: 't', url_path: 'u' },
              },
            },
          },
        },
        lanes: {
          'c.cred.search': { provider_instance_id: 'c.missing-cred', operation_id: 'search', latency: 'fast', cost: 'free' },
          'c.ep.search': { provider_instance_id: 'c.missing-endpoint', operation_id: 'search', latency: 'fast', cost: 'free' },
          'c.ok.search': { provider_instance_id: 'c.search-only', operation_id: 'search', latency: 'fast', cost: 'free' },
        },
      },
    });
    const caps = await runtime.capabilities();

    const missingCred = caps.providers.instances.find((i) => i.id === 'c.missing-cred');
    expect(missingCred).toMatchObject({
      availability: 'unavailable',
      credential: { requirement: 'required', configured: false },
      endpoint: { configured: true },
    });
    expect(missingCred?.issues.map((i) => i.code)).toContain('CREDENTIAL_NOT_CONFIGURED');
    expect(caps.search.lanes.find((l) => l.id === 'c.cred.search')?.issues.map((i) => i.code)).toContain('CREDENTIAL_NOT_CONFIGURED');

    const missingEp = caps.providers.instances.find((i) => i.id === 'c.missing-endpoint');
    expect(missingEp).toMatchObject({
      availability: 'unavailable',
      credential: { requirement: 'none', configured: false },
      endpoint: { configured: false },
    });
    expect(missingEp?.issues.map((i) => i.code)).toContain('ENDPOINT_NOT_CONFIGURED');
    expect(caps.search.lanes.find((l) => l.id === 'c.ep.search')?.issues.map((i) => i.code)).toContain('ENDPOINT_NOT_CONFIGURED');

    const okInst = caps.providers.instances.find((i) => i.id === 'c.search-only');
    expect(okInst).toMatchObject({
      availability: 'ready',
      endpoint: { configured: true },
    });
    expect(okInst?.issues.map((i) => i.code)).toContain('PROVIDER_PORTS_PARTIAL');
    expect(caps.search.lanes.find((l) => l.id === 'c.ok.search')?.availability).toBe('ready');
  });

  it('atomically replaces custom-http options.auth and preserves explicit nulls inside body templates', async () => {
    const home = await makeTempHome('nb-search-b3-merge-');
    const resolved = resolveConfiguration({
      env: { NB_SEARCH_HOME: home },
      cwd: home,
      homeDirectory: home,
      config: {
        provider_instances: {
          'c.merge': {
            provider_id: 'custom-http',
            enabled: true,
            options: {
              auth: { mode: 'header', header_name: 'X-Custom-Key', header_prefix: 'Token ' },
              search: {
                url: 'https://api.example.test/search',
                method: 'POST',
                body: { q: '{{query}}', filter: null, nested: { optional: null, keep: true } },
                response: { results_path: 'items', title_path: 't', url_path: 'u' },
              },
            },
          },
        },
      },
      overrides: {
        provider_instances: {
          'c.merge': {
            options: {
              auth: { mode: 'bearer' },
            },
          },
        },
      },
    });
    const opts = resolved.config.provider_instances['c.merge']!.options;
    expect(opts['auth']).toEqual({ mode: 'bearer' });
    expect((opts['search'] as Record<string, unknown>)['body']).toEqual({
      q: '{{query}}',
      filter: null,
      nested: { optional: null, keep: true },
    });
    expect(() => rootApi.customHttpOptionsSchema.parse(opts)).not.toThrow();

    // Root-level body: null must also be preserved as an opaque JSON value
    const nullBodyResolved = resolveConfiguration({
      env: { NB_SEARCH_HOME: home },
      cwd: home,
      homeDirectory: home,
      config: {
        provider_instances: {
          'c.nullbody': {
            provider_id: 'custom-http',
            enabled: true,
            options: {
              auth: { mode: 'none' },
              search: {
                url: 'https://api.example.test/search',
                method: 'POST',
                body: null,
                response: { results_path: 'items', title_path: 't', url_path: 'u' },
              },
            },
          },
        },
      },
    });
    const nullBodyOpts = nullBodyResolved.config.provider_instances['c.nullbody']!.options;
    expect((nullBodyOpts['search'] as Record<string, unknown>)['body']).toBeNull();
    expect(() => rootApi.customHttpOptionsSchema.parse(nullBodyOpts)).not.toThrow();
  });

  it('honors request.max_redirects inside GuardedHttpTransport.send even when wrapped', async () => {
    const { createGuardedHttpTransport } = await import('../src/providers/custom-http.ts');
    let fetchCalls = 0;
    const transport = createGuardedHttpTransport({
      fetch: async (input) => {
        fetchCalls += 1;
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return new Response(null, { status: 302, headers: { location: `${url}?hop=${String(fetchCalls)}` } });
      },
    });
    await expect(transport.send({
      url: 'https://93.184.216.34/start',
      method: 'GET',
      redirect: 'follow',
      max_redirects: 1,
      response_type: 'text',
      signal: AbortSignal.timeout(5_000),
    })).rejects.toThrow();
    expect(fetchCalls).toBe(2);
  });
});

describe('Batch 3 integration: KeyScheduler Perplexity 401 quota, DeepSeek 403 scope & split-endpoint quarantine', () => {
  it('rotates away from Perplexity 401 insufficient_quota without quarantining the key as invalid', async () => {
    const home = await makeTempHome('nb-search-b3-pplx-');
    const transport = new SequenceTransport([
      { status: 401, body: { error: { type: 'insufficient_quota', message: 'Quota exceeded' } } },
      { status: 200, body: { results: [{ title: 'Pplx OK', url: 'https://example.org/p', snippet: 'ok' }] } },
    ]);
    const runtime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home, NB_SEARCH_PERPLEXITY_API_KEY: 'pplx-key-1,pplx-key-2' },
      http_transport: transport,
      config: {
        provider_instances: {
          'perplexity.default': { key_strategy: 'priority' },
        },
      },
    });
    const res = await runtime.search({ action: 'run', query: 'quota test', lane: 'perplexity.search' });
    expect(res).toMatchObject({
      status: 'succeeded',
      output: { results: [{ title: 'Pplx OK', url: 'https://example.org/p' }] },
    });
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[0]!.headers?.['Authorization']).toBe('Bearer pplx-key-1');
    expect(transport.requests[1]!.headers?.['Authorization']).toBe('Bearer pplx-key-2');
  });

  it('does not quarantine a DeepSeek API key when /v1/tools/fetch returns 403 policy rejection', async () => {
    const home = await makeTempHome('nb-search-b3-ds-');
    const transport = new SequenceTransport([
      { status: 403, body: { error: { message: 'Target URL blocked by policy' } } },
      { status: 200, body: { results: [{ title: 'DS Search Still Works', url: 'https://example.org/ds', snippet: 'ok' }] } },
    ]);
    const runtime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home, NB_SEARCH_DEEPSEEK_API_KEY: 'ds-key-only' },
      http_transport: transport,
    });
    const fetchRes = await runtime.fetch({ url: 'https://blocked.example.test/private', pipeline: 'deepseek.fetch' });
    expect(fetchRes.action === 'run' && fetchRes.execution === 'sync' && fetchRes.status).toBe('failed');
    if (fetchRes.action === 'run' && fetchRes.execution === 'sync' && fetchRes.status === 'failed') {
      expect(fetchRes.lane_outcomes[0]?.error?.code).toBe('FETCH_HTTP_ERROR');
    }

    // Same single key MUST remain usable for subsequent DeepSeek calls
    const searchRes = await runtime.search({ action: 'run', query: 'after 403', lane: 'deepseek.search' });
    expect(searchRes).toMatchObject({
      status: 'succeeded',
      output: { results: [{ title: 'DS Search Still Works', url: 'https://example.org/ds' }] },
    });
  });

  it('still rotates keys on DeepSeek /v1/tools/search 403 even when body mentions blocked', async () => {
    const home = await makeTempHome('nb-search-b3-ds-search-403-');
    const transport = new SequenceTransport([
      { status: 403, body: { error: { message: 'API key blocked by administrator' } } },
      { status: 200, body: { results: [{ title: 'Rotated OK', url: 'https://example.org/ok', snippet: 'rotated' }] } },
    ]);
    const runtime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home, NB_SEARCH_DEEPSEEK_API_KEY: 'ds-bad,ds-good' },
      http_transport: transport,
      config: {
        provider_instances: {
          'deepseek.default': { key_strategy: 'priority' },
        },
      },
    });
    const res = await runtime.search({ action: 'run', query: 'rotate test', lane: 'deepseek.search' });
    expect(res).toMatchObject({
      status: 'succeeded',
      output: { results: [{ title: 'Rotated OK', url: 'https://example.org/ok' }] },
    });
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[0]!.headers?.['Authorization']).toBe('Bearer ds-bad');
    expect(transport.requests[1]!.headers?.['Authorization']).toBe('Bearer ds-good');
  });

  it('does not globally quarantine multi-key pool when a split-endpoint relay returns 401', async () => {
    const home = await makeTempHome('nb-search-b3-split-401-');
    const transport = new SequenceTransport([
      { status: 401, body: { error: 'relay unauthorized key 1' } },
      { status: 401, body: { error: 'relay unauthorized key 2' } },
      { status: 200, body: { results: [{ url: 'https://example.org/doc', title: 'Official Extract', full_content: '# Official OK' }] } },
    ]);
    const runtime = rootApi.createNbSearchRuntime({
      env: {
        NB_SEARCH_HOME: home,
        NB_SEARCH_PARALLEL_API_KEY: 'par-key-1,par-key-2',
        NB_SEARCH_PARALLEL_SEARCH_BASE_URL: 'https://relay.example.test/parallel',
      },
      http_transport: transport,
      config: {
        provider_instances: {
          'parallel.default': { key_strategy: 'priority' },
        },
      },
    });
    const relayFail = await runtime.search({ action: 'run', query: 'relay check', lane: 'parallel.search' });
    expect(relayFail.action === 'run' && relayFail.execution === 'sync' && relayFail.status).toBe('failed');

    // Official fetch endpoint on the same split instance must STILL succeed using key 1
    const officialFetch = await runtime.fetch({ url: 'https://example.org/doc', pipeline: 'parallel.extract' });
    expect(officialFetch).toMatchObject({
      status: 'succeeded',
      documents: [{ content: '# Official OK', title: 'Official Extract' }],
    });
    expect(transport.requests).toHaveLength(3);
    expect(transport.requests[2]!.url).toContain('https://api.parallel.ai/');
  });
});

describe('Final release review regressions (F1–F5)', () => {
  it('F1: propagates compat: tolerant through CLI snapshot, --doctor, and createCapturedNbSearchRuntime', async () => {
    const home = await makeTempHome('nb-search-f1-tolerant-');
    const configPath = join(home, 'config.json');
    const futureConfig = {
      schema_version: '4',
      future_top_level_key: { nested: true },
      provider_instances: {
        'future.default': { provider_id: 'future-provider-v9', enabled: true, options: {} },
      },
      lanes: {
        'future.search': { provider_instance_id: 'future.default', operation_id: 'search', latency: 'fast', cost: 'free' },
      },
      defaults: {
        search_lane: 'future.search',
        search_lane_fallbacks: ['wikipedia.search'],
      },
    };
    await writeFile(configPath, JSON.stringify(futureConfig, null, 2), 'utf8');

    // Strict mode still rejects unknown fields in CLI
    expect(() => loadCliConnection('local', { NB_SEARCH_HOME: home, NB_SEARCH_CONFIG: configPath })).toThrow(/CONFIGURATION_ERROR|invalid/i);
    expect(() => cliDoctor('local', { NB_SEARCH_HOME: home, NB_SEARCH_CONFIG: configPath })).toThrow(/CONFIGURATION_ERROR|invalid/i);

    // Tolerant env flows through CLI connection & --doctor
    const tolerantEnv = { NB_SEARCH_HOME: home, NB_SEARCH_CONFIG: configPath, NB_SEARCH_CONFIG_COMPAT: 'tolerant' };
    const doctor = cliDoctor('local', tolerantEnv) as { status: string; warnings?: Array<{ code: string }> };
    expect(doctor.status).toBe('succeeded');
    expect(doctor.warnings?.some((w) => w.code === 'UNKNOWN_CONFIG_FIELD')).toBe(true);

    const cliConn = loadCliConnection('local', tolerantEnv);
    const cliCaps = await cliConn.runtime.capabilities();
    expect(cliCaps.search.default_lane).toBe('wikipedia.search');

    // createCapturedNbSearchRuntime inherits resolved.compat without needing env or explicit compat option
    const captured = resolveCapturedConfiguration(
      { home, canonicalPath: configPath, canonical: futureConfig as never },
      { env: { NB_SEARCH_HOME: home }, cwd: home, homeDirectory: home, compat: 'tolerant' },
    );
    expect(captured.compat).toBe('tolerant');
    const capturedRuntime = rootApi.createCapturedNbSearchRuntime(captured, { env: { NB_SEARCH_HOME: home } });
    const capturedCaps = await capturedRuntime.capabilities();
    expect(capturedCaps.search.default_lane).toBe('wikipedia.search');
  });

  it('F2: rejects HTTP 3xx on credentialed Exa and Tavily requests without following or retrying', async () => {
    let firstHopHits = 0;
    let secondHopHits = 0;
    const server = await startLocalServer((req, res) => {
      if (req.url?.startsWith('/leaked')) {
        secondHopHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      firstHopHits += 1;
      res.writeHead(302, { location: '/leaked' });
      res.end();
    });

    const home = await makeTempHome('nb-search-f2-redirect-');
    const runtime = rootApi.createNbSearchRuntime({
      env: {
        NB_SEARCH_HOME: home,
        NB_SEARCH_EXA_API_KEY: 'exa-secret',
        NB_SEARCH_EXA_BASE_URL: server.url,
        NB_SEARCH_TAVILY_API_KEY: 'tavily-secret',
        NB_SEARCH_TAVILY_BASE_URL: server.url,
      },
      config: { execution: { retry_count: 2 } },
    });

    for (const lane of ['exa.search', 'exa.synthesis', 'tavily.search']) {
      firstHopHits = 0;
      secondHopHits = 0;
      const result = await runtime.search({ action: 'run', query: 'redirect check', lane });
      expect(result.action === 'run' && result.execution === 'sync' && result.status, lane).toBe('failed');
      expect(firstHopHits, lane).toBe(1);
      expect(secondHopHits, lane).toBe(0);
    }
  });

  it('F3: honors auth_mode across Exa/Tavily/Firecrawl and rejects unsupported auth_mode with CONFIGURATION_ERROR', async () => {
    const home = await makeTempHome('nb-search-f3-auth-mode-');
    const transport = new SequenceTransport([
      { status: 200, body: { results: [{ title: 'Exa Bearer', url: 'https://example.org/exa', text: 'ok' }] } },
      { status: 200, body: { results: [{ url: 'https://example.org/exa', title: 'Exa Contents', text: 'body' }] } },
      { status: 200, body: { results: [{ title: 'Tavily Key', url: 'https://example.org/tav', content: 'ok' }] } },
      { status: 200, body: { success: true, data: { web: [{ title: 'FC Key', url: 'https://example.org/fc', description: 'ok' }] } } },
    ]);
    const runtime = rootApi.createNbSearchRuntime({
      env: {
        NB_SEARCH_HOME: home,
        NB_SEARCH_EXA_API_KEY: 'exa-key',
        NB_SEARCH_TAVILY_API_KEY: 'tav-key',
        NB_SEARCH_FIRECRAWL_API_KEY: 'fc-key',
      },
      http_transport: transport,
      config: {
        provider_instances: {
          'exa.default': { search_base_url: 'https://relay.example.test/exa', search_auth_mode: 'bearer' },
          'tavily.default': { search_base_url: 'https://relay.example.test/tavily', search_auth_mode: 'x-api-key' },
          'firecrawl.default': { search_base_url: 'https://relay.example.test/firecrawl', auth_mode: 'x-api-key' },
        },
      },
    });

    await runtime.search({ action: 'run', query: 'exa bearer', lane: 'exa.search' });
    await runtime.fetch({ url: 'https://example.org/exa', pipeline: 'exa.contents' });
    await runtime.search({ action: 'run', query: 'tavily x-api-key', lane: 'tavily.search' });
    await runtime.search({ action: 'run', query: 'fc x-api-key', lane: 'firecrawl.search' });

    // Exa search uses bearer override; Exa contents stays native x-api-key
    expect(transport.requests[0]!.headers?.['Authorization']).toBe('Bearer exa-key');
    expect(transport.requests[0]!.headers?.['x-api-key']).toBeUndefined();
    expect(transport.requests[1]!.headers?.['x-api-key']).toBe('exa-key');
    // Tavily & Firecrawl honor x-api-key override
    expect(transport.requests[2]!.headers?.['X-API-Key']).toBe('tav-key');
    expect(transport.requests[2]!.headers?.['Authorization']).toBeUndefined();
    expect(transport.requests[3]!.headers?.['X-API-Key']).toBe('fc-key');

    // Unsupported explicit auth_mode throws CONFIGURATION_ERROR instead of silent ignore
    expect(() => loadConfiguration({ NB_SEARCH_HOME: home }, undefined, {
      cwd: home,
      homeDirectory: home,
      config: { provider_instances: { 'duckduckgo.default': { auth_mode: 'bearer' } } },
    })).toThrow(/does not support auth_mode "bearer"/);

    expect(() => loadConfiguration({ NB_SEARCH_HOME: home }, undefined, {
      cwd: home,
      homeDirectory: home,
      config: { provider_instances: { 'zhipu.default': { auth_mode: 'x-api-key' } } },
    })).toThrow(/does not support auth_mode "x-api-key"/);
  });

  it('F4: preserves a single trailing slash on custom-http absolute URL path templates while rejecting empty inner segments', async () => {
    const seenPaths: string[] = [];
    const server = await startLocalServer((req, res) => {
      seenPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ title: 'Slash OK', url: 'https://example.org/slash' }] }));
    });
    const home = await makeTempHome('nb-search-f4-slash-');
    const runtime = rootApi.createNbSearchRuntime({
      env: { NB_SEARCH_HOME: home },
      config: {
        provider_instances: {
          'c.slash': {
            provider_id: 'custom-http',
            enabled: true,
            options: {
              auth: { mode: 'none' },
              allow_private_network: true,
              search: {
                method: 'GET',
                url: `${server.url}/search/{{query}}/`,
                response: { results_path: 'items', title_path: 'title', url_path: 'url' },
              },
            },
          },
        },
        lanes: {
          'c.slash.search': { provider_instance_id: 'c.slash', operation_id: 'search', latency: 'fast', cost: 'free' },
        },
      },
    });
    const res = await runtime.search({ action: 'run', query: 'hello', lane: 'c.slash.search' });
    expect(res).toMatchObject({ status: 'succeeded', output: { results: [{ title: 'Slash OK' }] } });
    expect(seenPaths).toEqual(['/search/hello/']);

    // Internal empty segment // remains rejected at schema validation
    expect(() => rootApi.customHttpOptionsSchema.parse({
      auth: { mode: 'none' },
      search: {
        method: 'GET',
        url: 'https://example.com/search//{{query}}/',
        response: { results_path: 'items', title_path: 'title', url_path: 'url' },
      },
    })).toThrow();
  });

  it('F5: emits exactly one FALLBACK_SELECTED warning after final readiness in compat: tolerant', async () => {
    const home = await makeTempHome('nb-search-f5-fallback-');
    const app = loadConfiguration({ NB_SEARCH_HOME: home }, undefined, {
      cwd: home,
      homeDirectory: home,
      compat: 'tolerant',
      config: {
        defaults: {
          search_lane: 'missing.future',
          search_lane_fallbacks: ['tinyfish.search', 'wikipedia.search'],
        },
      },
    });
    expect(app.resolved.config.defaults.search_lane).toBe('wikipedia.search');
    const fallbackWarnings = app.warnings.filter((w) => w.code === 'FALLBACK_SELECTED' && w.path === 'defaults.search_lane');
    expect(fallbackWarnings).toHaveLength(1);
    expect(fallbackWarnings[0]).toMatchObject({
      code: 'FALLBACK_SELECTED',
      path: 'defaults.search_lane',
      target: 'missing.future',
      fallback: 'wikipedia.search',
    });
  });

  it('R2-F3: keyUsage respects search_auth_mode / auth_mode overrides and uses manual redirects', async () => {
    const home = await makeTempHome('nb-search-r2-f3-usage-');
    const captured: HttpRequest[] = [];
    const transport: HttpTransport = {
      async send<T>(req: HttpRequest) {
        captured.push(req);
        if (req.url.includes('/usage')) {
          return { status: 200, body: { key: { usage: 10, limit: 100 } } as T };
        }
        return { status: 200, body: { success: true, data: { remainingCredits: 500 } } as T };
      },
    };
    const app = createRuntimeComposition(
      {
        NB_SEARCH_HOME: home,
        NB_SEARCH_TAVILY_API_KEY: 'tavily-relay-key',
        NB_SEARCH_FIRECRAWL_API_KEY: 'firecrawl-relay-key',
      },
      {
        cwd: home,
        homeDirectory: home,
        transport,
        config: {
          provider_instances: {
            'tavily.default': { base_url: 'https://relay.example/tavily', search_auth_mode: 'x-api-key' },
            'firecrawl.default': { base_url: 'https://relay.example/firecrawl', auth_mode: 'x-api-key' },
          },
        },
      },
    );
    const usage = await app.runtime.keyUsage({ refresh: true });
    expect(usage.find((u) => u.provider_id === 'tavily')?.usage?.remaining).toBe(90);
    expect(usage.find((u) => u.provider_id === 'firecrawl')?.usage?.remaining).toBe(500);
    const tavilyReq = captured.find((r) => r.url.includes('/usage'));
    const firecrawlReq = captured.find((r) => r.url.includes('/credit-usage'));
    expect(tavilyReq).toMatchObject({
      headers: { 'X-API-Key': 'tavily-relay-key' },
      redirect: 'manual',
    });
    expect(firecrawlReq).toMatchObject({
      headers: { 'X-API-Key': 'firecrawl-relay-key' },
      redirect: 'manual',
    });
  });

  it('R2-F1: tolerant cliDoctor reports UNKNOWN_PROVIDER and real FALLBACK_SELECTED without network probes', async () => {
    const home = await makeTempHome('nb-search-r2-f1-doctor-');
    await writeFile(
      join(home, 'config.json'),
      JSON.stringify({
        schema_version: '4',
        provider_instances: {
          'future.default': { provider_id: 'future-v9-engine', enabled: true, options: {} },
        },
        lanes: {
          'future.search': { provider_instance_id: 'future.default', operation_id: 'search', latency: 'fast', cost: 'free' },
        },
        defaults: {
          search_lane: 'future.search',
          search_lane_fallbacks: ['tinyfish.search', 'wikipedia.search'],
        },
      }),
    );
    const report = cliDoctor('local', { NB_SEARCH_HOME: home, NB_SEARCH_CONFIG_COMPAT: 'tolerant' }) as {
      status: string;
      network_probed: boolean;
      warnings?: readonly { code: string; target?: string; fallback?: string }[];
    };
    expect(report.status).toBe('succeeded');
    expect(report.network_probed).toBe(false);
    expect(report.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'UNKNOWN_PROVIDER', target: 'future-v9-engine' }),
      expect.objectContaining({ code: 'FALLBACK_SELECTED', target: 'future.search', fallback: 'wikipedia.search' }),
    ]));
  });
});
