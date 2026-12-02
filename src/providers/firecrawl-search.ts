import { z } from 'zod';

import type { ProviderAuthMode } from '../config-schema.ts';
import { FIRECRAWL_ORIGIN } from '../provider-origins.ts';
import type { HttpTransport } from '../transport.ts';
import type { CredentialSlotId, ProviderInstanceId, ProviderResult, ProviderSearchRequest, SearchProvider } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import { assertSearchStatus, buildAuthHeaders, malformedSearchResponse, normalizedText, resolveEndpointPath, SEARCH_RESPONSE_MAX_BYTES, wrapProviderError } from './http-adapter.ts';

const firecrawlEnvelopeSchema = z.object({
  success: z.literal(true),
  data: z.object({ web: z.array(z.unknown()) }).passthrough(),
}).passthrough();
const firecrawlResultSchema = z.object({
  title: z.string().optional(),
  url: z.string(),
  description: z.string().optional(),
  snippet: z.string().optional(),
}).passthrough();

export interface FirecrawlSearchProviderOptions {
  apiKey: string;
  transport: HttpTransport;
  baseUrl?: string;
  authMode?: ProviderAuthMode;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export class FirecrawlSearchProvider implements SearchProvider {
  readonly name = 'firecrawl' as const;
  readonly provider_id = 'firecrawl' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly auth: ReturnType<typeof buildAuthHeaders>;

  constructor(private readonly options: FirecrawlSearchProviderOptions) {
    this.provider_instance_id = options.providerInstanceId ?? 'firecrawl.default';
    this.credential_slot_id = options.credentialSlotId;
    this.endpoint = resolveEndpointPath(options.baseUrl ?? FIRECRAWL_ORIGIN, '/v2/search');
    this.auth = buildAuthHeaders(options.apiKey, { kind: 'header', name: 'Authorization', prefix: 'Bearer ' }, options.authMode);
    this.redactions = [...new Set([...this.auth.redactions, this.endpoint])];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { ...this.auth.headers, 'Content-Type': 'application/json' },
        body: { query: request.query, limit: request.limit, sources: ['web'] },
        response_type: 'json',
        max_response_bytes: SEARCH_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        auth_injection: this.auth.auth_injection,
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      const parsed = firecrawlEnvelopeSchema.safeParse(response.body);
      if (!parsed.success) throw malformedSearchResponse(this.name, parsed.error);
      return projectResults(parsed.data.data.web, request.limit);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

function projectResults(rows: readonly unknown[], limit: number): ProviderResult[] {
  const results: ProviderResult[] = [];
  for (const row of rows.slice(0, 100)) {
    const parsed = firecrawlResultSchema.safeParse(row);
    if (!parsed.success) continue;
    const url = normalizedText(parsed.data.url);
    if (normalizeUrl(url) === undefined) continue;
    results.push({
      title: normalizedText(parsed.data.title),
      url,
      snippet: normalizedText(parsed.data.description ?? parsed.data.snippet),
    });
    if (results.length >= limit) break;
  }
  return results;
}
