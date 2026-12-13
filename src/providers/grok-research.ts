import { setTimeout as delay } from 'node:timers/promises';

import { NbSearchError } from '../errors.ts';
import { RELAY_RESPONSE_MAX_BYTES } from '../relay-parser.ts';
import { ResponseLimitError, type JsonTransport } from '../transport.ts';
import type { CredentialSlotId, ProviderInstanceId, QueryExecutionRequest } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  assertSearchStatus,
  isRecord,
  normalizedText,
  validateEndpointBaseUrl,
  wrapProviderError,
} from './http-adapter.ts';

export type GrokResearchProfile = 'quick' | 'deep';
export type GrokResearchEffort = 'low' | 'medium' | 'high';
export type GrokResearchFocus = 'general' | 'x';
export type GrokResearchLogicalStatus = 'succeeded' | 'partial' | 'empty';
export type RemoteCancelConfirmation = 'confirmed' | 'unconfirmed';

export interface GrokResearchProfileBudget { timeout_ms: number; max_turns: number; effort: GrokResearchEffort }
export const GROK_RESEARCH_PROFILES: Readonly<Record<GrokResearchProfile, GrokResearchProfileBudget>> = {
  quick: { timeout_ms: 120_000, max_turns: 4, effort: 'low' },
  deep: { timeout_ms: 300_000, max_turns: 8, effort: 'medium' },
};
const DEADLINE_MARGIN_MS = 10_000;
const MAX_POLL_WAIT_MS = 5_000;
const MIN_POLL_WAIT_MS = 100;
const DEFAULT_POLL_WAIT_MS = 1_000;
const CANCEL_TIMEOUT_MS = 5_000;
const SUBMIT_ATTEMPTS = 3;
const MAX_SOURCES = 32;
const TERMINAL_REMOTE_STATES = new Set(['succeeded', 'failed', 'cancelled']);

export interface GrokResearchProviderOptions {
  apiKey: string;
  transport: JsonTransport;
  baseUrl: string;
  focus: GrokResearchFocus;
  profile?: GrokResearchProfile;
  maxTurns?: number;
  effort?: GrokResearchEffort;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export interface GrokResearchTaskOutcome {
  status: GrokResearchLogicalStatus;
  result: {
    capability: 'research-task';
    task_id: string;
    content: string;
    sources: readonly { url: string; title?: string; source: 'provider-grounding' }[];
    model?: string;
  };
}

export function validateGrokResearchProfile(value: unknown): asserts value is GrokResearchProfile {
  if (value !== 'quick' && value !== 'deep') throw new NbSearchError('CONFIGURATION_ERROR', 'grok-research profile must be quick or deep.');
}
export function validateGrokResearchEffort(value: unknown): asserts value is GrokResearchEffort {
  if (value !== 'low' && value !== 'medium' && value !== 'high') throw new NbSearchError('CONFIGURATION_ERROR', 'grok-research effort must be low, medium, or high.');
}
export function validateGrokResearchMaxTurns(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 16) throw new NbSearchError('CONFIGURATION_ERROR', 'grok-research max_turns must be an integer between 1 and 16.');
}

/** Base URL of the research job collection; deliberately separate from the /v1/responses synthesis endpoint. */
export function resolveGrokResearchJobsUrl(value: string): string {
  const url = validateEndpointBaseUrl(value, 'grok-research base URL');
  const path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/research/jobs')) url.pathname = path;
  else if (path.endsWith('/v1')) url.pathname = `${path}/research/jobs`;
  else url.pathname = `${path}/v1/research/jobs`;
  return url.toString();
}

export class GrokResearchProvider {
  readonly name = 'grok-research' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly jobsEndpoint: string;
  private readonly authorization: string;
  private readonly profile: GrokResearchProfile;
  private readonly maxTurns: number;
  private readonly effort: GrokResearchEffort;

  constructor(private readonly options: GrokResearchProviderOptions) {
    const profile = options.profile ?? 'deep';
    validateGrokResearchProfile(profile);
    this.profile = profile;
    this.maxTurns = options.maxTurns ?? GROK_RESEARCH_PROFILES[profile].max_turns;
    this.effort = options.effort ?? GROK_RESEARCH_PROFILES[profile].effort;
    validateGrokResearchMaxTurns(this.maxTurns);
    validateGrokResearchEffort(this.effort);
    this.provider_instance_id = options.providerInstanceId ?? 'grok-research.default';
    this.credential_slot_id = options.credentialSlotId;
    this.jobsEndpoint = resolveGrokResearchJobsUrl(options.baseUrl);
    this.authorization = `Bearer ${options.apiKey}`;
    this.redactions = [options.apiKey, encodeURIComponent(options.apiKey), options.baseUrl, this.jobsEndpoint, this.authorization];
  }

  /**
   * Submits one research job under the caller-visible local job id, polls the lease until a
   * terminal state, and returns the validated terminal result with its logical status intact.
   */
  async researchTask(request: QueryExecutionRequest): Promise<GrokResearchTaskOutcome> {
    const job = request.job;
    if (job === undefined) {
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'grok-research requires the local job context; use async execution.', false, this.name);
    }
    const clock = this.options.clock ?? (() => new Date());
    const createdAtMs = Date.parse(job.created_at);
    const timeoutMs = request.timeout_ms ?? GROK_RESEARCH_PROFILES[this.profile].timeout_ms;
    if (!Number.isFinite(createdAtMs) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'grok-research job timing context is invalid.', false, this.name);
    }
    const deadlineAtMs = createdAtMs + timeoutMs - DEADLINE_MARGIN_MS;
    if (deadlineAtMs <= clock().getTime()) {
      throw new NbSearchError('DEADLINE_EXCEEDED', 'grok-research remaining budget cannot cover submission, retrieval, and cancellation.', false, this.name);
    }
    const putBody = {
      query: request.query,
      focus: this.options.focus,
      profile: this.profile,
      max_turns: this.maxTurns,
      effort: this.effort,
      max_sources: Math.max(1, Math.min(MAX_SOURCES, request.limit)),
      as_of_utc: new Date(createdAtMs).toISOString(),
      deadline_at: new Date(deadlineAtMs).toISOString(),
    };
    try {
      await this.submitJob(job.job_id, putBody, request.signal);
      const state = await this.awaitTerminal(job.job_id, request.signal);
      if (state === 'cancelled') throw new NbSearchError('CANCELLED', 'grok-research task was cancelled.');
      return await this.fetchResult(job.job_id, state, request.signal);
    } catch (error) {
      if (request.signal.aborted) throw error;
      if (error instanceof ResponseLimitError) throw malformedGrokResearchError(error);
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }

  /**
   * Best-effort remote cancellation with an independent short timeout: never reuses an aborted
   * execution signal. 'confirmed' means the service acknowledged a terminal or absent job;
   * anything short of that acknowledgement stays observable as 'unconfirmed' and the lease is
   * the fallback. Never throws.
   */
  async cancelRemoteJob(jobId: string): Promise<RemoteCancelConfirmation> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.jobUrl(jobId, 'cancel'),
        method: 'POST',
        headers: this.headers(),
        response_type: 'json',
        max_response_bytes: RELAY_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
      });
      if (response.status === 404) return 'confirmed';
      if (response.status < 200 || response.status >= 300) return 'unconfirmed';
      const state = isRecord(response.body) ? response.body['state'] : undefined;
      return typeof state === 'string' && TERMINAL_REMOTE_STATES.has(state) ? 'confirmed' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }

  private headers(): Record<string, string> {
    return { Authorization: this.authorization, 'Content-Type': 'application/json' };
  }

  private jobUrl(jobId: string, suffix?: 'poll' | 'result' | 'cancel'): string {
    const base = `${this.jobsEndpoint}/${encodeURIComponent(jobId)}`;
    return suffix === undefined ? base : `${base}/${suffix}`;
  }

  /** Idempotent creation: the frozen body is byte-identical across retries, so a lost acknowledgement is recovered by re-issuing the same PUT. */
  private async submitJob(jobId: string, body: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < SUBMIT_ATTEMPTS; attempt += 1) {
      if (signal.aborted) throw signal.reason;
      try {
        const response = await this.options.transport.send<unknown>({
          url: this.jobUrl(jobId),
          method: 'PUT',
          headers: this.headers(),
          body,
          response_type: 'json',
          max_response_bytes: RELAY_RESPONSE_MAX_BYTES,
          redirect: 'manual',
          signal,
        });
        if (response.status === 409) {
          throw new NbSearchError('JOB_CONFLICT', 'grok-research job id is bound to a different remote request.', false, this.name, { data: { status: 409 } });
        }
        assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
        if (isRecord(response.body)) {
          if (response.body['job_id'] !== undefined && response.body['job_id'] !== jobId) throw malformedGrokResearchError();
          if (response.body['state'] === 'cancelled') throw new NbSearchError('CANCELLED', 'grok-research task was cancelled.');
        }
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error;
        if (!submitRetryable(error) || attempt === SUBMIT_ATTEMPTS - 1) throw error;
        await delay(500 * (attempt + 1) * 2, undefined, { signal });
      }
    }
    throw lastError;
  }

  private async awaitTerminal(jobId: string, signal: AbortSignal): Promise<'succeeded' | 'failed' | 'cancelled'> {
    for (;;) {
      const response = await this.options.transport.send<unknown>({
        url: this.jobUrl(jobId, 'poll'),
        method: 'POST',
        headers: this.headers(),
        response_type: 'json',
        max_response_bytes: RELAY_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        signal,
      });
      if (response.status === 404) {
        throw new NbSearchError('PROVIDER_UNAVAILABLE', 'grok-research remote job is unknown to the service.', false, this.name, { data: { status: 404 } });
      }
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      if (!isRecord(response.body)) throw malformedGrokResearchError();
      if (response.body['job_id'] !== undefined && response.body['job_id'] !== jobId) throw malformedGrokResearchError();
      const state = response.body['state'];
      if (state === 'succeeded' || state === 'failed' || state === 'cancelled') return state;
      if (state !== 'queued' && state !== 'running' && state !== 'cancelling') throw malformedGrokResearchError();
      const wait = pollWaitMs(response.body['poll_after_ms']);
      await delay(wait, undefined, { signal });
    }
  }

  private async fetchResult(jobId: string, terminal: 'succeeded' | 'failed', signal: AbortSignal): Promise<GrokResearchTaskOutcome> {
    let response;
    try {
      response = await this.options.transport.send<unknown>({
        url: this.jobUrl(jobId, 'result'),
        method: 'GET',
        headers: this.headers(),
        response_type: 'json',
        max_response_bytes: RELAY_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      if (terminal === 'failed') throw researchTaskFailedError(error);
      throw error;
    }
    if (terminal === 'failed' && (response.status === 409 || response.status === 410 || response.status === 404)) {
      throw researchTaskFailedError();
    }
    if (response.status === 409 || response.status === 410) {
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'grok-research result is unavailable for a terminal job.', false, this.name, { data: { status: response.status } });
    }
    assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
    if (!isRecord(response.body)) throw terminal === 'failed' ? researchTaskFailedError() : malformedGrokResearchError();
    const body = response.body;
    const status = body['status'];
    if (status !== 'succeeded' && status !== 'partial' && status !== 'empty') {
      throw terminal === 'failed' ? researchTaskFailedError() : malformedGrokResearchError();
    }
    const content = typeof body['content'] === 'string' ? body['content'] : '';
    if (status === 'succeeded' && content.trim() === '') throw malformedGrokResearchError();
    const model = typeof body['model'] === 'string' && body['model'].trim() !== '' ? body['model'].trim() : undefined;
    return {
      status,
      result: {
        capability: 'research-task',
        task_id: jobId,
        content,
        sources: researchSources(body['sources']),
        ...(model === undefined ? {} : { model }),
      },
    };
  }
}

function submitRetryable(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return error instanceof NbSearchError && error.code === 'PROVIDER_UNAVAILABLE' && error.retryable;
}

function pollWaitMs(value: unknown): number {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_POLL_WAIT_MS;
  return Math.max(MIN_POLL_WAIT_MS, Math.min(MAX_POLL_WAIT_MS, ms));
}

function researchSources(value: unknown): readonly { url: string; title?: string; source: 'provider-grounding' }[] {
  if (!Array.isArray(value)) return [];
  const sources: { url: string; title?: string; source: 'provider-grounding' }[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 100)) {
    if (!isRecord(item) || typeof item['url'] !== 'string' || Buffer.byteLength(item['url'], 'utf8') > 2048) continue;
    const url = normalizeUrl(item['url']);
    if (url === undefined || seen.has(url)) continue;
    seen.add(url);
    const title = normalizedText(item['title']);
    sources.push({ url, ...(title === '' ? {} : { title: truncateBytes(title, 512) }), source: 'provider-grounding' });
    if (sources.length >= MAX_SOURCES) break;
  }
  return sources;
}

function truncateBytes(value: string, maximum: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maximum) return value;
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), 'utf8') > maximum) end -= 1;
  return value.slice(0, end);
}

function malformedGrokResearchError(cause?: unknown): NbSearchError {
  return new NbSearchError('PROVIDER_UNAVAILABLE', 'grok-research returned malformed research content.', false, 'grok-research', { cause });
}

function researchTaskFailedError(cause?: unknown): NbSearchError {
  return new NbSearchError('PROVIDER_UNAVAILABLE', 'grok-research task failed without a retrievable result.', false, 'grok-research', { cause, data: { task_status: 'failed' } });
}
