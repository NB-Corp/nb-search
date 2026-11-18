import { fixtureDirectIo, type FixtureResponse } from './direct-fixture.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeComposition } from '../src/app.ts';
import type { CanonicalConfigPatch } from '../src/config-schema.ts';
import { NbSearchError } from '../src/errors.ts';
import type { ProviderRegistration } from '../src/provider-registry.ts';
import { fetchRunSyncEnvelopeSchema } from '../src/response-schemas.ts';
import type { FetchProviderResult, PublicErrorCode } from '../src/types.ts';
import { directFetchIoForEnvironment } from '../src/direct-proxy.ts';
import type { HttpRequest } from '../src/transport.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('fetch serial lane chain', () => {
  it('returns short marker-like content by default without calling the fallback', async () => {
    let fallbackCalls = 0;
    const app = await runtime(['a.fetch', 'b.fetch'], { a: async (url) => document(url, 'cf-challenge'), b: async (url) => { fallbackCalls += 1; return document(url, 'fallback'); } });
    const result = await app.runtime.fetch({ action: 'run', source: { kind: 'url', url: 'https://example.com' } });
    expect(result).toMatchObject({ status: 'succeeded', documents: [{ content: 'cf-challenge', source_lane: 'a.fetch' }], lane_outcomes: [{ lane: 'a.fetch', state: 'succeeded' }] });
    expect(result.lane_outcomes).toHaveLength(1); expect(fallbackCalls).toBe(0);
  });
  it('runs lanes in order and short-circuits after the first qualified document', async () => {
    const calls = { a: 0, b: 0, c: 0 }; const app = await runtime(['a.fetch', 'b.fetch', 'c.fetch'], {
      a: async (url) => { calls.a += 1; return document(url, 'a'.repeat(600)); },
      b: async (url) => { calls.b += 1; return document(url, 'b'.repeat(600)); },
      c: async (url) => { calls.c += 1; return document(url, 'c'.repeat(600)); },
    });
    const value = await app.runtime.fetch({ url: 'https://example.com' });
    expect(value).toMatchObject({ status: 'succeeded', documents: [{ source_lane: 'a.fetch' }], lane_outcomes: [{ lane: 'a.fetch', state: 'succeeded' }] });
    expect(calls).toEqual({ a: 1, b: 0, c: 0 });
  });

  it('preserves duplicate lane entries as configured', async () => { let calls = 0; const app = await runtime(['a.fetch', 'a.fetch'], { a: async (url) => { calls += 1; if (calls === 1) throw httpError(403); return document(url, 'a'.repeat(600)); } }); const value = await app.runtime.fetch({ url: 'https://example.com' }); expect(value.status).toBe('succeeded'); expect(value.lane_outcomes.map((item) => item.lane)).toEqual(['a.fetch', 'a.fetch']); expect(calls).toBe(2); });

  it('falls back after a classified failure and preserves outcome order', async () => {
    const calls = { a: 0, b: 0, c: 0 }; const app = await runtime(['a.fetch', 'b.fetch', 'c.fetch'], {
      a: async () => { calls.a += 1; throw httpError(403); },
      b: async (url) => { calls.b += 1; return document(url, 'b'.repeat(600)); },
      c: async (url) => { calls.c += 1; return document(url, 'c'.repeat(600)); },
    });
    const value = await app.runtime.fetch({ url: 'https://example.com' });
    expect(value.documents[0]?.source_lane).toBe('b.fetch'); expect(value.lane_outcomes.map((item) => item.lane)).toEqual(['a.fetch', 'b.fetch']); expect(calls).toEqual({ a: 1, b: 1, c: 0 });
  });

  it.each([403, 429, 500, 418])('falls back after HTTP %s', async (status) => {
    let second = 0; const app = await runtime(['a.fetch', 'b.fetch'], { a: async () => { throw httpError(status); }, b: async (url) => { second += 1; return document(url, 'b'.repeat(600)); } });
    const value = await app.runtime.fetch({ url: 'https://example.com' }); expect(value.status).toBe('succeeded'); expect(second).toBe(1);
  });

  it.each([[404, 'FETCH_HTTP_ERROR'], [410, 'FETCH_HTTP_ERROR'], [0, 'FETCH_BLOCKED'], [0, 'FETCH_CONTENT_TYPE_REJECTED']] as const)('terminates after %s %s', async (status, code) => {
    let second = 0; const app = await runtime(['a.fetch', 'b.fetch'], { a: async () => { if (code === 'FETCH_HTTP_ERROR') throw httpError(status); throw new NbSearchError(code, code); }, b: async (url) => { second += 1; return document(url, 'b'.repeat(600)); } });
    const value = await app.runtime.fetch({ url: 'https://example.com' }); expect(value.status).toBe('failed'); expect(value.lane_outcomes).toHaveLength(1); expect(second).toBe(0);
  });

  it('falls back after a transport error and records all outcomes when every lane fails', async () => {
    const app = await runtime(['a.fetch', 'b.fetch', 'c.fetch'], { a: async () => { throw new Error('transport'); }, b: async () => { throw httpError(500); }, c: async () => { throw new NbSearchError('QUALITY_GATE_FAILED', 'quality'); } });
    const value = await app.runtime.fetch({ url: 'https://example.com' }); expect(value.status).toBe('failed'); expect(value.lane_outcomes.map((item) => item.lane)).toEqual(['a.fetch', 'b.fetch', 'c.fetch']);
  });

  it('applies both quality rules case-insensitively and supports disabling each rule', async () => {
    const short = await runtime(['a.fetch', 'b.fetch'], { a: async (url) => document(url, 'short'), b: async (url) => document(url, 'b'.repeat(20)) }, { quality: { min_content_chars: 10, blocked_markers: [] } });
    const shortValue = await short.runtime.fetch({ url: 'https://example.com' }); expect(shortValue.documents[0]?.source_lane).toBe('b.fetch'); expect(shortValue.lane_outcomes[0]?.error?.code).toBe('QUALITY_GATE_FAILED');
    const marker = await runtime(['a.fetch', 'b.fetch'], { a: async (url) => document(url, 'Please Enable JavaScript now'), b: async (url) => document(url, 'usable content') }, { quality: { min_content_chars: 0, blocked_markers: ['please enable javascript'] } });
    const markerValue = await marker.runtime.fetch({ url: 'https://example.com' }); expect(markerValue.documents[0]?.source_lane).toBe('b.fetch'); expect(markerValue.lane_outcomes[0]?.error?.code).toBe('QUALITY_GATE_FAILED');
    const disabledLength = await runtime(['a.fetch'], { a: async (url) => document(url, '') }, { quality: { min_content_chars: 0, blocked_markers: [] } }); expect((await disabledLength.runtime.fetch({ url: 'https://example.com' })).status).toBe('empty');
    const disabledMarkers = await runtime(['a.fetch'], { a: async (url) => document(url, 'JUST A MOMENT') }, { quality: { min_content_chars: 0, blocked_markers: [] } }); expect((await disabledMarkers.runtime.fetch({ url: 'https://example.com' })).status).toBe('succeeded');
  });

  it('records unavailable lanes as skipped without consuming calls', async () => {
    let calls = 0; const app = await runtime(['a.fetch', 'b.fetch'], { a: async () => { calls += 1; throw new Error(); }, b: async (url) => { calls += 1; return document(url, 'b'.repeat(600)); } }, { disabled: ['a'] });
    const value = await app.runtime.fetch({ url: 'https://example.com' }); expect(value.lane_outcomes).toMatchObject([{ lane: 'a.fetch', state: 'skipped', error: { code: 'LANE_NOT_CONFIGURED' } }, { lane: 'b.fetch', state: 'succeeded' }]); expect(calls).toBe(1);
    const none = await runtime(['a.fetch', 'b.fetch'], {}, { disabled: ['a', 'b'] }); const failed = await none.runtime.fetch({ url: 'https://example.com' }); expect(failed.status).toBe('failed'); expect(failed.lane_outcomes.every((item) => item.state === 'skipped')).toBe(true); expect(failed.hints.some((item) => item.code === 'FETCH_CHAIN_UNAVAILABLE')).toBe(true);
  });

  it('uses an explicit lane without touching the configured chain', async () => {
    const calls = { a: 0, b: 0, c: 0 }; const app = await runtime(['a.fetch', 'b.fetch'], { a: async (url) => { calls.a += 1; return document(url, 'a'); }, b: async (url) => { calls.b += 1; return document(url, 'b'); }, c: async (url) => { calls.c += 1; return document(url, 'c'); } }, { quality: { min_content_chars: 0, blocked_markers: [] } });
    const value = await app.runtime.fetch({ action: 'run', source: { kind: 'url', url: 'https://example.com' }, pipeline: 'c.fetch' }); expect(value.documents[0]?.source_lane).toBe('c.fetch'); expect(value.selection).toEqual({ source: 'pipeline', pipeline: 'c.fetch' }); expect(calls).toEqual({ a: 0, b: 0, c: 1 });
  });

  it('shares provider-call budget and deadline across the chain', async () => {
    let a = 0; let b = 0; const budget = await runtime(['a.fetch', 'b.fetch'], { a: async () => { a += 1; throw new NbSearchError('PROVIDER_UNAVAILABLE', 'retry', true); }, b: async (url) => { b += 1; return document(url, 'b'); } }, { max_provider_calls: 1, retry_count: 1, quality: { min_content_chars: 0, blocked_markers: [] } });
    const budgetValue = await budget.runtime.fetch({ url: 'https://example.com' }); expect(budgetValue.status).toBe('failed'); expect(a).toBe(1); expect(b).toBe(0); expect(budgetValue.hints.some((item) => item.code === 'BUDGET_EXCEEDED')).toBe(true);
    const deadline = await runtime(['a.fetch', 'b.fetch'], { a: async (_url, signal) => await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })), b: async (url) => { b += 1; return document(url, 'b'); } }, { quality: { min_content_chars: 0, blocked_markers: [] } });
    const deadlineValue = await deadline.runtime.fetch({ url: 'https://example.com', timeout_ms: 100 }); expect(deadlineValue.status).toBe('timed_out'); expect(deadlineValue.lane_outcomes).toMatchObject([{ lane: 'a.fetch', state: 'timeout' }]); expect(b).toBe(0);
  });

  it('stops after 1 direct.fetch attempt on raw.githubusercontent.com 404 and emits FETCH_REMEDIATION_HINT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nb-search-fetch-remediation-gh-')); roots.push(root);
    let directCalls = 0; let fallbackCalls = 0;
    const io = fixtureDirectIo({ async fetch() { directCalls += 1; return { status: 404 }; } });
    const app = createRuntimeComposition({}, {
      cwd: root,
      homeDirectory: root,
      test_only_direct_fetch_io: io,
      provider_registrations: [registration('b', async (url) => { fallbackCalls += 1; return document(url, 'fallback content'); })],
      config: {
        home: root,
        jobs_root: join(root, 'jobs'),
        provider_instances: { 'b.default': { provider_id: 'b', enabled: true, options: {} } },
        lanes: { 'b.fetch': { provider_instance_id: 'b.default', operation_id: 'fetch', latency: 'fast', cost: 'free' } },
        defaults: { fetch_chain: [{ input_kind: 'url', pipelines: ['direct.fetch', 'b.fetch'] }] },
        execution: { retry_count: 1, fetch: { quality: { min_content_chars: 0, blocked_markers: [] } } },
      },
    });
    const value = await app.runtime.fetch({ url: 'https://raw.githubusercontent.com/org/repo/main/missing.ts' });
    expect(directCalls).toBe(1);
    expect(fallbackCalls).toBe(0);
    expect(value.status).toBe('failed');
    expect(value.documents).toEqual([]);
    expect(value.lane_outcomes).toHaveLength(1);
    expect(value.hints).toContainEqual({
      code: 'FETCH_REMEDIATION_HINT',
      message: expect.stringMatching(/https:\/\/api\.github\.com\/repos\/org\/repo.*git\/trees/s),
      data: { retryable: false, target_host: 'raw.githubusercontent.com', repo: 'org/repo', metadata_api: 'https://api.github.com/repos/org/repo' },
    });
    expect(fetchRunSyncEnvelopeSchema.safeParse(value).success).toBe(true);
  });

  it('still falls back to the next pipeline after HTTP 403 on direct.fetch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nb-search-fetch-403-fallback-')); roots.push(root);
    let directCalls = 0; let fallbackCalls = 0;
    const io = fixtureDirectIo({ async fetch() { directCalls += 1; return { status: 403 }; } });
    const app = createRuntimeComposition({}, {
      cwd: root,
      homeDirectory: root,
      test_only_direct_fetch_io: io,
      provider_registrations: [registration('b', async (url) => { fallbackCalls += 1; return document(url, 'b'.repeat(600)); })],
      config: {
        home: root,
        jobs_root: join(root, 'jobs'),
        provider_instances: { 'b.default': { provider_id: 'b', enabled: true, options: {} } },
        lanes: { 'b.fetch': { provider_instance_id: 'b.default', operation_id: 'fetch', latency: 'fast', cost: 'free' } },
        defaults: { fetch_chain: [{ input_kind: 'url', pipelines: ['direct.fetch', 'b.fetch'] }] },
        execution: { retry_count: 0, fetch: { quality: { min_content_chars: 0, blocked_markers: [] } } },
      },
    });
    const value = await app.runtime.fetch({ url: 'https://example.com/protected' });
    expect(directCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    expect(value).toMatchObject({ status: 'succeeded', documents: [{ source_lane: 'b.fetch' }] });
    expect(value.hints.some((hint) => hint.code === 'FETCH_REMEDIATION_HINT')).toBe(false);
    expect(fetchRunSyncEnvelopeSchema.safeParse(value).success).toBe(true);
  });

  it('terminates immediately on FETCH_BLOCKED in chain with FETCH_REMEDIATION_HINT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nb-search-fetch-blocked-hint-')); roots.push(root);
    let lookupCalls = 0; let fetchCalls = 0; let fallbackCalls = 0;
    const io = fixtureDirectIo({
      async lookup() { lookupCalls += 1; return ['127.0.0.1']; },
      async fetch() { fetchCalls += 1; throw new Error('must not fetch blocked address'); },
    });
    const app = createRuntimeComposition({}, {
      cwd: root,
      homeDirectory: root,
      test_only_direct_fetch_io: io,
      provider_registrations: [registration('b', async (url) => { fallbackCalls += 1; return document(url, 'fallback'); })],
      config: {
        home: root,
        jobs_root: join(root, 'jobs'),
        provider_instances: { 'b.default': { provider_id: 'b', enabled: true, options: {} } },
        lanes: { 'b.fetch': { provider_instance_id: 'b.default', operation_id: 'fetch', latency: 'fast', cost: 'free' } },
        defaults: { fetch_chain: [{ input_kind: 'url', pipelines: ['direct.fetch', 'b.fetch'] }] },
        execution: { retry_count: 1, fetch: { quality: { min_content_chars: 0, blocked_markers: [] } } },
      },
    });
    const value = await app.runtime.fetch({ url: 'https://internal.example.test/secret' });
    expect(lookupCalls).toBe(1);
    expect(fetchCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
    expect(value.status).toBe('failed');
    expect(value.lane_outcomes).toMatchObject([{ lane: 'direct.fetch', error: { code: 'FETCH_BLOCKED', retryable: false } }]);
    expect(value.hints).toContainEqual({
      code: 'FETCH_REMEDIATION_HINT',
      message: expect.stringContaining('SSRF protection'),
      data: { retryable: false },
    });
    expect(fetchRunSyncEnvelopeSchema.safeParse(value).success).toBe(true);
  });

  it.each([['198.18.0.1', '198.19.255.254'], ['198.18.0.1', '93.184.216.34']])('falls back after synthetic-only unsafe DNS answers (%s, %s) and never dials direct', async (...addresses) => {
    const { app, cloudRequests, directCalls } = await dnsChain(addresses);
    const result = await app.runtime.fetch({ url: 'https://example.com' });
    expect(result).toMatchObject({
      status: 'succeeded', documents: [{ source_lane: 'jina.reader' }], lane_outcomes: [
        { lane: 'direct.fetch', error: { code: 'FETCH_BLOCKED', retryable: false, data: { reason: 'synthetic_dns_without_proxy' } } },
        { lane: 'jina.reader', state: 'succeeded' },
      ],
    });
    expect(fetchRunSyncEnvelopeSchema.safeParse(result).success).toBe(true);
    expect(directCalls()).toBe(0);
    expect(cloudRequests).toEqual([expect.objectContaining({ url: 'https://r.jina.ai/https://example.com' })]);
  });

  it('reports the synthetic-DNS block and proxy guidance when direct.fetch is the only hop', async () => {
    const { app, cloudRequests, directCalls } = await dnsChain(['198.18.0.1']);
    const result = await app.runtime.fetch({ url: 'https://example.com', pipeline: 'direct.fetch' });
    expect(result).toMatchObject({ status: 'failed', lane_outcomes: [{ error: { code: 'FETCH_BLOCKED', data: { reason: 'synthetic_dns_without_proxy' } } }] });
    expect(result.hints).toContainEqual({ code: 'FETCH_REMEDIATION_HINT', message: expect.stringContaining('proxy'), data: { retryable: false, reason: 'synthetic_dns_without_proxy' } });
    expect(cloudRequests).toHaveLength(0);
    expect(directCalls()).toBe(0);
  });

  it.each(['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '100.64.0.1', '169.254.0.1', '::1', 'fc00::1', 'fe80::1'])('stops before cloud fallback when synthetic DNS is mixed with %s', async (privateAddress) => {
    const { app, cloudRequests, directCalls } = await dnsChain(['198.18.0.1', privateAddress]);
    expect(await app.runtime.fetch({ url: 'https://example.com' })).toMatchObject({
      status: 'failed', lane_outcomes: [{ lane: 'direct.fetch', error: { code: 'FETCH_BLOCKED' } }],
    });
    expect(cloudRequests).toHaveLength(0);
    expect(directCalls()).toBe(0);
  });

  it.each(['https://localhost.', 'https://printer.local.', 'https://service.internal', 'https://gateway'])('never falls back for a local hostname (%s) even with a synthetic DNS answer', async (url) => {
    const { app, cloudRequests, directCalls } = await dnsChain(['198.18.0.1']);
    expect(await app.runtime.fetch({ url })).toMatchObject({ status: 'failed', lane_outcomes: [{ lane: 'direct.fetch', error: { code: 'FETCH_BLOCKED' } }] });
    expect(cloudRequests).toHaveLength(0);
    expect(directCalls()).toBe(0);
  });

  it('never falls back for a literal synthetic address or an unsafe redirect', async () => {
    const { app, cloudRequests, directCalls } = await dnsChain(['93.184.216.34'], { location: 'https://printer.local' });
    expect(await app.runtime.fetch({ url: 'https://198.18.0.1' })).toMatchObject({ status: 'failed', lane_outcomes: [], error: { code: 'FETCH_BLOCKED' } });
    expect(await app.runtime.fetch({ url: 'https://example.com' })).toMatchObject({ status: 'failed', lane_outcomes: [{ lane: 'direct.fetch', error: { code: 'FETCH_BLOCKED' } }] });
    expect(cloudRequests).toHaveLength(0);
    expect(directCalls()).toBe(1);
  });

  it('keeps direct.fetch when an explicit proxy is selected for the synthetic address', async () => {
    const { app, cloudRequests, directCalls } = await dnsChain(['198.18.0.1'], { proxy: 'https://gateway.example.test' });
    expect(await app.runtime.fetch({ url: 'https://example.com' })).toMatchObject({ status: 'succeeded', documents: [{ source_lane: 'direct.fetch' }] });
    expect(directCalls()).toBe(1);
    expect(cloudRequests).toHaveLength(0);
  });

  it('emits FETCH_REMEDIATION_HINT for deterministic terminal 401/404/410 on non-GitHub hosts', async () => {
    for (const status of [401, 404, 410] as const) {
      let second = 0;
      const app = await runtime(['a.fetch', 'b.fetch'], {
        a: async () => { throw httpError(status); },
        b: async (url) => { second += 1; return document(url, 'b'.repeat(600)); },
      });
      const value = await app.runtime.fetch({ url: 'https://example.com/missing' });
      expect(second).toBe(0);
      expect(value.hints).toContainEqual({
        code: 'FETCH_REMEDIATION_HINT',
        message: `Upstream target returned deterministic HTTP ${String(status)}; retrying the same URL will fail.`,
        data: { retryable: false, status, target_host: 'example.com' },
      });
      expect(fetchRunSyncEnvelopeSchema.safeParse(value).success).toBe(true);
    }
  });
});

async function dnsChain(addresses: string[], options: { location?: string; proxy?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'nb-search-fake-ip-chain-')); roots.push(root);
  let direct = 0;
  const cloudRequests: HttpRequest[] = [];
  const app = createRuntimeComposition({}, {
    cwd: root, homeDirectory: root,
    config: { defaults: { fetch_chain: [{ input_kind: 'url', pipelines: ['direct.fetch', 'jina.reader'] }] } },
    test_only_direct_fetch_io: {
      ...directFetchIoForEnvironment(options.proxy === undefined ? {} : { HTTPS_PROXY: options.proxy }),
      ...fixtureDirectIo({ async lookup() { return addresses; }, fetch(): FixtureResponse {
        direct++;
        return options.location === undefined ? { status: 200, headers: { 'content-type': 'text/plain' }, body: 'direct document' } : { status: 302, headers: { location: options.location } };
      } }),
    },
    transport: { async send<T>(input: HttpRequest) { cloudRequests.push(input); return { status: 200, body: 'cloud document' as T }; } },
  });
  return { app, cloudRequests, directCalls: () => direct };
}

type FetchBehavior = (url: string, signal: AbortSignal) => Promise<FetchProviderResult>;
async function runtime(chain: string[], behaviors: Record<string, FetchBehavior> = {}, options: { quality?: { min_content_chars: number; blocked_markers: string[] }; disabled?: string[]; max_provider_calls?: number; retry_count?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'nb-search-fetch-chain-')); roots.push(root); const ids = [...new Set([...chain.map(prefix), ...Object.keys(behaviors)])]; const registrations = ids.map((id) => registration(id, behaviors[id])); const provider_instances: Record<string, { provider_id: string; enabled: boolean; options: {} }> = {}; const lanes: Record<string, { provider_instance_id: string; operation_id: string; latency: 'fast'; cost: 'free' }> = {};
  for (const id of ids) { provider_instances[`${id}.default`] = { provider_id: id, enabled: !(options.disabled ?? []).includes(id), options: {} }; lanes[`${id}.fetch`] = { provider_instance_id: `${id}.default`, operation_id: 'fetch', latency: 'fast', cost: 'free' }; }
  const config: CanonicalConfigPatch = { home: root, jobs_root: join(root, 'jobs'), provider_instances, lanes, defaults: { fetch_chain: [{ input_kind: 'url', pipelines: chain }] }, execution: { retry_count: options.retry_count ?? 0, max_provider_calls: options.max_provider_calls ?? 64, fetch: { ...(options.quality === undefined ? {} : { quality: options.quality }) } } };
  return createRuntimeComposition({}, { cwd: root, homeDirectory: root, config, provider_registrations: registrations });
}
function registration(id: string, behavior: FetchBehavior | undefined): ProviderRegistration { return { descriptor: { provider_id: id, adapter_version: 'test-1', query_operations: [], fetch_operations: [{ operation_id: 'fetch', schema_id: 'nb-search.fetch@1', input_kinds: ['url'], media_types: ['text/plain'], representations: ['markdown', 'text'], execution_modes: ['sync'], egress: 'url', stages: [{ id: `${id}.fetch`, role: 'reader' }] }], activation: { credential: 'none', endpoint: 'none' }, option_keys: [] }, create: () => ({ query: {}, fetch: { fetch: { name: id, async fetch(request) { if (request.source.kind !== 'url') throw new Error(); return await (behavior?.(request.source.url, request.signal) ?? Promise.resolve(document(request.source.url, 'default'.repeat(100), request.representation))); } } } }) }; }
function prefix(lane: string): string { return lane.split('.')[0]!; }
function document(url: string, content: string, representation: 'markdown' | 'text' = 'markdown'): FetchProviderResult { return { url, final_url: url, content, content_type: 'text/plain', media_type: 'text/plain', representation, format: 'text', byte_length: Buffer.byteLength(content), truncated: false, warnings: [] }; }
function httpError(status: number): NbSearchError { return new NbSearchError('FETCH_HTTP_ERROR', `HTTP ${String(status)}`, status >= 500, 'test', { data: { status } }); }
