import { z } from 'zod';

import type { ProviderAuthMode } from '../config-schema.ts';
import { NbSearchError } from '../errors.ts';
import { BRAVE_ORIGIN } from '../provider-origins.ts';
import type { HttpTransport } from '../transport.ts';
import type { CredentialSlotId, ProviderInstanceId, ProviderResult, ProviderSearchRequest, SearchProvider } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  SEARCH_RESPONSE_MAX_BYTES,
  assertSearchStatus,
  buildAuthHeaders,
  isRecord,
  malformedSearchResponse,
  normalizedText,
  resolveEndpointPath,
  wrapProviderError,
} from './http-adapter.ts';

const braveEnvelopeSchema = z.object({
  web: z.object({ results: z.array(z.unknown()) }).passthrough().optional(),
}).passthrough();
const braveResultSchema = z.object({
  title: z.string().optional(),
  url: z.string(),
  description: z.string().optional(),
  age: z.string().optional(),
}).passthrough();

const braveLlmContextEnvelopeSchema = z.object({
  grounding: z.object({
    generic: z.array(z.unknown()).optional(),
  }).passthrough().optional(),
  sources: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
const braveLlmContextItemSchema = z.object({
  url: z.string(),
  title: z.string().optional(),
  snippets: z.array(z.string()).optional(),
}).passthrough();

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export interface BraveSearchProviderOptions {
  apiKey: string;
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export class BraveSearchProvider implements SearchProvider {
  readonly name = 'brave' as const;
  readonly provider_id = 'brave' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: BraveSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'brave.default';
    this.credential_slot_id = options.credentialSlotId;
    this.endpoint = resolveEndpointPath(options.baseUrl ?? BRAVE_ORIGIN, '/res/v1/web/search');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-Subscription-Token' }, options.authMode);
    this.redactions = [...this.auth.redactions, this.endpoint, ...(options.baseUrl === undefined ? [] : [options.baseUrl])];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      validateBraveQuery(request.query, 400, 50);
      const endpoint = new URL(this.endpoint);
      endpoint.searchParams.set('q', request.query);
      endpoint.searchParams.set('count', String(Math.min(request.limit, 20)));
      if (request.freshness !== undefined) endpoint.searchParams.set('freshness', request.freshness);
      const response = await this.options.transport.send<unknown>({
        url: endpoint.toString(),
        method: 'GET',
        headers: { Accept: 'application/json', ...this.auth.headers },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      const parsed = braveEnvelopeSchema.safeParse(response.body);
      if (!parsed.success) throw malformedSearchResponse(this.name, parsed.error);
      return projectWebResults(parsed.data.web?.results ?? [], request.limit);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export class BraveLlmContextProvider implements SearchProvider {
  readonly name = 'brave' as const;
  readonly provider_id = 'brave' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: BraveSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'brave.default';
    this.credential_slot_id = options.credentialSlotId;
    this.endpoint = resolveEndpointPath(options.baseUrl ?? BRAVE_ORIGIN, '/res/v1/llm/context');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'X-Subscription-Token' }, options.authMode);
    this.redactions = [...this.auth.redactions, this.endpoint, ...(options.baseUrl === undefined ? [] : [options.baseUrl])];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      validateBraveQuery(request.query, 600, 75);
      const cappedLimit = Math.min(request.limit, 50);
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...this.auth.headers },
        body: {
          q: request.query,
          enable_source_metadata: true,
          count: cappedLimit,
          maximum_number_of_urls: cappedLimit,
          ...(request.freshness === undefined ? {} : { freshness: request.freshness }),
        },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      const parsed = braveLlmContextEnvelopeSchema.safeParse(response.body);
      if (!parsed.success) throw malformedSearchResponse(this.name, parsed.error);
      return projectLlmContextResults(parsed.data.grounding?.generic ?? [], parsed.data.sources, request.limit);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

function validateBraveQuery(query: string, maxCharacters: number, maxWords: number): void {
  const characters = [...query].length;
  const words = query.trim().split(/\s+/u).length;
  if (characters <= maxCharacters && words <= maxWords) return;
  throw new NbSearchError('INVALID_INPUT', 'Brave search query exceeds the upstream limit.', false, 'brave', {
    data: { characters, words, max_characters: maxCharacters, max_words: maxWords },
  });
}

function projectWebResults(rows: readonly unknown[], limit: number): ProviderResult[] {
  const results: ProviderResult[] = [];
  for (const row of rows.slice(0, 100)) {
    const parsed = braveResultSchema.safeParse(row);
    if (!parsed.success) continue;
    const url = normalizedText(parsed.data.url);
    if (normalizeUrl(url) === undefined) continue;
    const published = normalizedText(parsed.data.age);
    results.push({
      title: normalizedText(parsed.data.title),
      url,
      snippet: normalizedText(parsed.data.description),
      ...(published === '' ? {} : { published_at: published }),
    });
    if (results.length >= limit) break;
  }
  return results;
}

function projectLlmContextResults(
  rows: readonly unknown[],
  sources: Readonly<Record<string, unknown>> | undefined,
  limit: number,
): ProviderResult[] {
  const results: ProviderResult[] = [];
  for (const row of rows.slice(0, 100)) {
    const parsed = braveLlmContextItemSchema.safeParse(row);
    if (!parsed.success) continue;
    const url = normalizedText(parsed.data.url);
    if (normalizeUrl(url) === undefined) continue;
    const snippet = (parsed.data.snippets ?? []).map((entry) => entry.trim()).filter(Boolean).join('\n\n');
    const published = extractSourceIsoDate(sources?.[url] ?? sources?.[parsed.data.url]);
    results.push({
      title: normalizedText(parsed.data.title),
      url,
      snippet,
      ...(published === undefined ? {} : { published_at: published }),
    });
    if (results.length >= limit) break;
  }
  return results;
}

function extractSourceIsoDate(source: unknown): string | undefined {
  if (!isRecord(source)) return undefined;
  const age = source['age'];
  if (typeof age === 'string') {
    const trimmed = age.trim();
    return ISO_DATE_PATTERN.test(trimmed) ? trimmed : undefined;
  }
  if (Array.isArray(age)) {
    for (const item of age) {
      if (typeof item === 'string' && ISO_DATE_PATTERN.test(item.trim())) return item.trim();
    }
  }
  return undefined;
}
