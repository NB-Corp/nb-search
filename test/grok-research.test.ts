import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryJobRunnerFromSnapshot, createRuntimeComposition, type RuntimeComposition } from '../src/app.ts';
import type { CanonicalConfigPatch } from '../src/config-schema.ts';
import { GrokResearchProvider } from '../src/providers/grok-research.ts';
import type { JsonRequest, JsonResponse, JsonTransport } from '../src/transport.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

const BASE_URL = 'https://research.example.test/api';
const JOBS_PREFIX = '/api/v1/research/jobs';

interface ServerJob { state: string; putBody: unknown }

/** Deterministic in-process research sidecar: no network, no sleeps; hangs only resolve through the request abort signal. */
class FakeResearchServer implements JsonTransport {
  readonly requests: JsonRequest[] = [];
  readonly pollCounts = new Map<string, number>();
  private readonly jobs = new Map<string, ServerJob>();
  pollScript: Record<string, unknown>[] = [];
  onPoll?: (job: ServerJob, count: number) => JsonResponse | 'hang';
  resultBody: unknown = { status: 'succeeded', content: 'research answer', sources: [{ url: 'https://evidence.test/a', title: 'Evidence A' }], model: 'grok-research-x' };
  resultStatus = 200;
  putStatus?: number;
  tombstoneId?: string;
  failNextPut = false;
  cancelResponse: { status: number; body: unknown } = { status: 200, body: { job_id: 'unused', state: 'cancelled' } };

  async send<T>(request: JsonRequest): Promise<JsonResponse<T>> {
    this.requests.push(request);
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${JOBS_PREFIX}/`)) throw new Error(`unexpected request ${request.method} ${request.url}`);
    const rest = url.pathname.slice(`${JOBS_PREFIX}/`.length).split('/');
    const jobId = decodeURIComponent(rest[0]!);
    const suffix = rest[1];
    if (request.method === 'PUT' && suffix === undefined) {
      if (this.failNextPut) { this.failNextPut = false; throw new TypeError('fetch failed'); }
      if (this.putStatus !== undefined) return { status: this.putStatus, headers: {}, body: {} as T };
      if (jobId === this.tombstoneId) return { status: 200, headers: {}, body: { job_id: jobId, state: 'cancelled' } as T };
      if (!this.jobs.has(jobId)) this.jobs.set(jobId, { state: 'queued', putBody: request.body });
      return { status: 202, headers: {}, body: { job_id: jobId, state: 'queued', poll_after_ms: 100 } as T };
    }
    if (request.method === 'POST' && suffix === 'poll') {
      if (!this.jobs.has(jobId)) return { status: 404, headers: {}, body: {} as T };
      const count = (this.pollCounts.get(jobId) ?? 0) + 1;
      this.pollCounts.set(jobId, count);
      const job = this.jobs.get(jobId)!;
      if (this.onPoll !== undefined) {
        const outcome = this.onPoll(job, count);
        if (outcome === 'hang') return await new Promise<JsonResponse<T>>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
        return outcome as JsonResponse<T>;
      }
      const scripted = this.pollScript.shift();
      const state = typeof scripted?.['state'] === 'string' ? scripted['state'] : count >= 2 ? 'succeeded' : 'running';
      job.state = state;
      return { status: 200, headers: {}, body: { job_id: jobId, state, poll_after_ms: 100, ...scripted } as T };
    }
    if (request.method === 'GET' && suffix === 'result') {
      if (!this.jobs.has(jobId)) return { status: 404, headers: {}, body: {} as T };
      return { status: this.resultStatus, headers: {}, body: this.resultBody as T };
    }
    if (request.method === 'POST' && suffix === 'cancel') {
      if (!this.jobs.has(jobId)) return { status: 404, headers: {}, body: {} as T };
      return { status: this.cancelResponse.status, headers: {}, body: this.cancelResponse.body as T };
    }
    throw new Error(`unexpected request ${request.method} ${request.url}`);
  }

  requestsFor(jobId: string, method: string, suffix?: string): JsonRequest[] {
    const encoded = encodeURIComponent(jobId);
    return this.requests.filter((request) => {
      const path = new URL(request.url).pathname;
      if (!path.startsWith(`${JOBS_PREFIX}/${encoded}`)) return false;
      const tail = path.slice(`${JOBS_PREFIX}/${encoded}`.length).replace(/^\//, '');
      return request.method === method && (suffix === undefined ? tail === '' : tail === suffix);
    });
  }
}

interface Fixture {
  root: string;
  env: Record<string, string>;
  app: RuntimeComposition;
  server: FakeResearchServer;
  now?: () => Date;
}

async function fixture(server: FakeResearchServer, options: { execution?: Record<string, unknown>; instanceOptions?: Record<string, unknown>; disableDetachedAsync?: boolean; env?: Record<string, string>; now?: () => Date } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'nb-search-grok-research-'));
  roots.push(root);
  const env = { NB_SEARCH_GROK_RESEARCH_API_KEY: 'research-key', NB_SEARCH_GROK_RESEARCH_BASE_URL: BASE_URL, ...options.env };
  const config: CanonicalConfigPatch = {
    home: root,
    jobs_root: join(root, 'jobs'),
    execution: { retry_count: 0, ...options.execution },
    ...(options.instanceOptions === undefined ? {} : { provider_instances: { 'grok-research.default': { provider_id: 'grok-research', enabled: true, credential_slot_id: 'grok-research.default', options: options.instanceOptions } } }),
  };
  const app = createRuntimeComposition(env, {
    cwd: root,
    homeDirectory: root,
    transport: server,
    launcher: { async launch() {} },
    config,
    ...(options.disableDetachedAsync === true ? { disable_detached_async: true } : {}),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { root, env, app, server, ...(options.now === undefined ? {} : { now: options.now }) };
}

async function drive(f: Fixture, jobId: string): Promise<void> {
  const snapshot = await f.app.store.readExecutionSnapshot(jobId);
  await createQueryJobRunnerFromSnapshot(snapshot, f.app.store, f.env, { transport: f.server, ...(f.now === undefined ? {} : { now: f.now }) }).run(jobId);
}

async function startResearch(f: Fixture, key: string, extra: Record<string, unknown> = {}): Promise<string> {
  const started = await f.app.runtime.search({ action: 'run', query: 'research question', lane: 'grok.research', execution: 'async', idempotency_key: key, ...extra });
  if (started.action !== 'run' || started.execution !== 'async' || started.job === undefined) throw new Error(`unexpected start envelope ${JSON.stringify(started)}`);
  return started.job.job_id;
}

async function readAll(f: Fixture, jobId: string): Promise<unknown> {
  const chunks: Buffer[] = [];
  let cursor: string | undefined;
  do {
    const page = await f.app.runtime.search({ action: 'read', job_id: jobId, ...(cursor === undefined ? {} : { cursor }) });
    if (page.action !== 'read') throw new Error();
    chunks.push(...page.chunks.map((chunk) => Buffer.from(chunk.data_base64, 'base64')));
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

describe('grok-research async-only lane', () => {
  it('rejects sync execution with LANE_EXECUTION_UNSUPPORTED and zero outbound requests', async () => {
    const server = new FakeResearchServer();
    const f = await fixture(server);
    const explicit = await f.app.runtime.search({ action: 'run', query: 'q', lane: 'grok.research', execution: 'sync' });
    expect(explicit).toMatchObject({ execution: 'sync', status: 'failed', error: { code: 'LANE_EXECUTION_UNSUPPORTED' } });
    const defaulted = await f.app.runtime.search({ action: 'run', query: 'q', lane: 'grok.research' });
    expect(defaulted).toMatchObject({ status: 'failed', error: { code: 'LANE_EXECUTION_UNSUPPORTED' } });
    expect(server.requests).toHaveLength(0);
  });

  it.each([['a', 'b'], ['a']])('rejects array queries with INVALID_INPUT and zero outbound requests (%j)', async (...queries: string[]) => {
    const server = new FakeResearchServer();
    const f = await fixture(server);
    const envelope = await f.app.runtime.search({ action: 'run', query: queries, lane: 'grok.research', execution: 'async', idempotency_key: `arr-${queries.length}` });
    expect(envelope).toMatchObject({ execution: 'async', status: 'failed', error: { code: 'INVALID_INPUT' } });
    expect(server.requests).toHaveLength(0);
    expect(await f.app.store.listRecords()).toHaveLength(0);
  });

  it('runs the full async chain with a frozen PUT body, poll clamping, logical status and citation contract', async () => {
    const server = new FakeResearchServer();
    const f = await fixture(server, { execution: { retry_count: 2 } });
    const jobId = await startResearch(f, 'full-chain');
    const snapshot = await f.app.store.readExecutionSnapshot(jobId);
    expect(snapshot.request.retry_count).toBe(0);
    expect(snapshot.request.timeout_ms).toBe(300_000);
    await drive(f, jobId);

    const puts = server.requestsFor(jobId, 'PUT');
    expect(puts).toHaveLength(1);
    const put = puts[0]!;
    expect(put.url).toBe(`${BASE_URL}/v1/research/jobs/${jobId}`);
    const record = await f.app.store.read(jobId);
    expect(put.body).toMatchObject({
      query: 'research question',
      focus: 'general',
      profile: 'deep',
      max_turns: 8,
      effort: 'medium',
      max_sources: 8,
      as_of_utc: record.created_at,
    });
    const body = put.body as Record<string, unknown>;
    expect(Date.parse(body['deadline_at'] as string)).toBe(Date.parse(record.created_at) + 300_000 - 10_000);
    expect(put.headers).toMatchObject({ Authorization: 'Bearer research-key' });

    const polls = server.requestsFor(jobId, 'POST', 'poll');
    expect(polls.length).toBeGreaterThanOrEqual(1);
    const results = server.requestsFor(jobId, 'GET', 'result');
    expect(results).toHaveLength(1);

    const got = await f.app.runtime.search({ action: 'get', job_id: jobId });
    expect(got).toMatchObject({ action: 'get', state: 'succeeded' });
    const stored = await readAll(f, jobId) as Record<string, unknown>;
    expect(stored).toMatchObject({ channel: 'typed', lane: 'grok.research', schema_id: 'nb-search.research@1', status: 'succeeded' });
    const data = stored['data'] as Record<string, unknown>;
    expect(data).toMatchObject({
      capability: 'research-task',
      task_id: jobId,
      content: 'research answer',
      model: 'grok-research-x',
      citation_status: { claim_linked_citations: false, evidence_map_available: false, semantic_verification: false },
    });
    expect(data['sources']).toEqual([{ url: 'https://evidence.test/a', title: 'Evidence A', source: 'provider-grounding' }]);
    expect(data['metrics']).toBeUndefined();
    expect(data['gaps']).toBeUndefined();
  });

  it('fails the job with JOB_CONFLICT when the remote id is bound to a different body', async () => {
    const server = new FakeResearchServer();
    server.putStatus = 409;
    const f = await fixture(server);
    const jobId = await startResearch(f, 'conflict');
    await drive(f, jobId);
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'failed', error: { code: 'JOB_CONFLICT' } });
    expect(server.requestsFor(jobId, 'POST', 'poll')).toHaveLength(0);
  });

  it.each(['partial', 'empty'] as const)('preserves remote logical status %s in the artifact', async (logical) => {
    const server = new FakeResearchServer();
    server.resultBody = { status: logical, content: logical === 'empty' ? '' : 'partial findings', sources: [] };
    const f = await fixture(server);
    const jobId = await startResearch(f, `logical-${logical}`);
    await drive(f, jobId);
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'succeeded' });
    const stored = await readAll(f, jobId) as Record<string, unknown>;
    expect(stored['status']).toBe(logical);
    expect((stored['data'] as Record<string, unknown>)['content']).toBe(logical === 'empty' ? '' : 'partial findings');
    // A terminated remote task needs no remote cancellation.
    expect(server.requestsFor(jobId, 'POST', 'cancel')).toHaveLength(0);
    expect((await f.app.store.read(jobId)).remote_cancel).toBeUndefined();
  });

  it('cancels a running remote job through an independent cancellation request and records confirmation', async () => {
    const server = new FakeResearchServer();
    server.onPoll = () => 'hang';
    const f = await fixture(server);
    const jobId = await startResearch(f, 'cancel-running');
    const running = drive(f, jobId);
    await vi.waitFor(() => { expect(server.pollCounts.get(jobId) ?? 0).toBeGreaterThan(0); }, { timeout: 3_000, interval: 5 });
    const cancel = await f.app.runtime.search({ action: 'cancel', job_id: jobId });
    expect(cancel).toMatchObject({ action: 'cancel', cancel_requested: true });
    await running;
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'cancelled', remote_cancel: { state: 'confirmed' } });
    expect(server.requestsFor(jobId, 'POST', 'cancel').length).toBeGreaterThanOrEqual(1);
    const cancelRequest = server.requestsFor(jobId, 'POST', 'cancel')[0]!;
    expect(cancelRequest.method).toBe('POST');
    expect(cancelRequest.body).toBeUndefined();
  });

  it('records unconfirmed when remote cancellation cannot be acknowledged', async () => {
    const server = new FakeResearchServer();
    server.onPoll = () => 'hang';
    server.cancelResponse = { status: 500, body: {} };
    const f = await fixture(server);
    const jobId = await startResearch(f, 'cancel-unconfirmed');
    const running = drive(f, jobId);
    await vi.waitFor(() => { expect(server.pollCounts.get(jobId) ?? 0).toBeGreaterThan(0); }, { timeout: 3_000, interval: 5 });
    await f.app.runtime.search({ action: 'cancel', job_id: jobId });
    await running;
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'cancelled', remote_cancel: { state: 'unconfirmed' } });
  });

  it('never touches the network when a queued job is cancelled before submission', async () => {
    const server = new FakeResearchServer();
    const f = await fixture(server);
    const jobId = await startResearch(f, 'cancel-queued');
    const cancel = await f.app.runtime.search({ action: 'cancel', job_id: jobId });
    expect(cancel).toMatchObject({ state: 'cancelled', cancel_requested: true });
    expect(server.requests).toHaveLength(0);
    expect((await f.app.store.read(jobId)).remote_cancel).toBeUndefined();
  });

  it('reports CANCELLED without polling when a late PUT hits a cancellation tombstone', async () => {
    const server = new FakeResearchServer();
    const jobId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    server.tombstoneId = jobId;
    const createdAt = '2026-01-01T00:00:00.000Z';
    const provider = new GrokResearchProvider({ apiKey: 'key', transport: server, baseUrl: BASE_URL, focus: 'general', clock: () => new Date(createdAt) });
    await expect(provider.researchTask({
      query: 'q', limit: 8, request_time_utc: createdAt,
      job: { job_id: jobId, created_at: createdAt },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'CANCELLED', retryable: false });
    expect(server.requestsFor(jobId, 'PUT')).toHaveLength(1);
    expect(server.requestsFor(jobId, 'POST', 'poll')).toHaveLength(0);
  });

  it('recovers a lost submission acknowledgement through the byte-identical idempotent PUT', async () => {
    const server = new FakeResearchServer();
    server.failNextPut = true;
    const f = await fixture(server);
    const jobId = await startResearch(f, 'idempotent-retry');
    await drive(f, jobId);
    const puts = server.requestsFor(jobId, 'PUT');
    expect(puts).toHaveLength(2);
    expect(JSON.stringify(puts[0]!.body)).toBe(JSON.stringify(puts[1]!.body));
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'succeeded' });
  }, 15_000);

  it('cancels the remote job when the local worker deadline fires', async () => {
    const server = new FakeResearchServer();
    server.onPoll = () => 'hang';
    const now = () => new Date('2026-01-01T00:00:00.000Z');
    const f = await fixture(server, { now });
    const jobId = await startResearch(f, 'deadline', { timeout_ms: 11_000 });
    await drive(f, jobId);
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'failed', error: { code: 'DEADLINE_EXCEEDED' }, remote_cancel: { state: 'confirmed' } });
    expect(server.requestsFor(jobId, 'POST', 'cancel').length).toBeGreaterThanOrEqual(1);
    // The frozen remote deadline reserves the 10s retrieval/cancellation margin.
    const put = server.requestsFor(jobId, 'PUT')[0]!;
    expect(Date.parse((put.body as Record<string, unknown>)['deadline_at'] as string)).toBe(Date.parse('2026-01-01T00:00:00.000Z') + 1_000);
  }, 25_000);

  it('refuses submission without any outbound request when the remaining budget cannot cover the margin', async () => {
    const server = new FakeResearchServer();
    const provider = new GrokResearchProvider({ apiKey: 'key', transport: server, baseUrl: BASE_URL, focus: 'general', clock: () => new Date('2026-01-01T00:00:09.000Z') });
    await expect(provider.researchTask({
      query: 'q',
      limit: 8,
      request_time_utc: '2026-01-01T00:00:00.000Z',
      timeout_ms: 10_000,
      job: { job_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', created_at: '2026-01-01T00:00:00.000Z' },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED', retryable: false });
    expect(server.requests).toHaveLength(0);
  });

  it('requires the local job context and never submits in sync-shaped calls', async () => {
    const server = new FakeResearchServer();
    const provider = new GrokResearchProvider({ apiKey: 'key', transport: server, baseUrl: BASE_URL, focus: 'general' });
    await expect(provider.researchTask({ query: 'q', limit: 8, request_time_utc: '2026-01-01T00:00:00.000Z', signal: new AbortController().signal })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: false });
    expect(server.requests).toHaveLength(0);
  });

  it('derives profile budgets: quick caps at 120s, deep at 300s, caller budgets win when shorter', async () => {
    const cases = [
      { key: 'quick', instanceOptions: { profile: 'quick' }, extra: {}, expectedBudgetMs: 120_000 },
      { key: 'deep', instanceOptions: undefined, extra: {}, expectedBudgetMs: 300_000 },
      { key: 'caller', instanceOptions: undefined, extra: { timeout_ms: 60_000 }, expectedBudgetMs: 60_000 },
    ];
    for (const item of cases) {
      const server = new FakeResearchServer();
      const f = await fixture(server, { ...(item.instanceOptions === undefined ? {} : { instanceOptions: item.instanceOptions }) });
      const jobId = await startResearch(f, `budget-${item.key}`, item.extra);
      const snapshot = await f.app.store.readExecutionSnapshot(jobId);
      expect(snapshot.request.timeout_ms).toBe(item.expectedBudgetMs);
      await drive(f, jobId);
      const put = server.requestsFor(jobId, 'PUT')[0]!;
      const body = put.body as Record<string, unknown>;
      const record = await f.app.store.read(jobId);
      expect(Date.parse(body['deadline_at'] as string)).toBe(Date.parse(record.created_at) + item.expectedBudgetMs - 10_000);
      if (item.key === 'quick') expect(body).toMatchObject({ profile: 'quick', max_turns: 4, effort: 'low' });
    }
  }, 20_000);

  it('projects async-only capabilities and honors endpoint and detached-async availability', async () => {
    const server = new FakeResearchServer();
    const ready = await fixture(server);
    const lanes = Object.fromEntries((await ready.app.runtime.capabilities()).search.lanes.map((lane) => [lane.id, lane]));
    expect(lanes['grok.research']).toMatchObject({ availability: 'ready', execution_modes: ['async'] });
    expect(lanes['grok.x-research']).toMatchObject({ availability: 'ready', execution_modes: ['async'] });

    const noEndpoint = await fixture(server, { env: { NB_SEARCH_GROK_RESEARCH_BASE_URL: '' } });
    const noEndpointLanes = Object.fromEntries((await noEndpoint.app.runtime.capabilities()).search.lanes.map((lane) => [lane.id, lane]));
    expect(noEndpointLanes['grok.research']).toMatchObject({ availability: 'unavailable' });
    expect(noEndpointLanes['grok.research']?.issues.some((issue) => issue.code === 'ENDPOINT_NOT_CONFIGURED')).toBe(true);

    const detached = await fixture(server, { disableDetachedAsync: true });
    const detachedLanes = Object.fromEntries((await detached.app.runtime.capabilities()).search.lanes.map((lane) => [lane.id, lane]));
    expect(detachedLanes['grok.research']).toMatchObject({ availability: 'unavailable' });
    expect(detachedLanes['grok.research']?.issues.some((issue) => issue.code === 'LANE_EXECUTION_UNSUPPORTED')).toBe(true);
  });

  it('fails the job when the remote task ends in state failed without a result', async () => {
    const server = new FakeResearchServer();
    server.pollScript = [{ state: 'failed', poll_after_ms: 100 }];
    server.resultStatus = 409;
    const f = await fixture(server);
    const jobId = await startResearch(f, 'remote-failed');
    await drive(f, jobId);
    expect(await f.app.runtime.search({ action: 'get', job_id: jobId })).toMatchObject({ state: 'failed', error: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('focuses x-research jobs on X while sharing the async-only contract', async () => {
    const server = new FakeResearchServer();
    const f = await fixture(server);
    const started = await f.app.runtime.search({ action: 'run', query: 'x research', lane: 'grok.x-research', execution: 'async', idempotency_key: 'x-focus' });
    if (started.action !== 'run' || started.execution !== 'async' || started.job === undefined) throw new Error();
    await drive(f, started.job.job_id);
    const put = server.requestsFor(started.job.job_id, 'PUT')[0]!;
    expect((put.body as Record<string, unknown>)['focus']).toBe('x');
    expect(await f.app.runtime.search({ action: 'get', job_id: started.job.job_id })).toMatchObject({ state: 'succeeded' });
  });
});
