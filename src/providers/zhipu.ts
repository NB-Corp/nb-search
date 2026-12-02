import { z } from 'zod';

import { NbSearchError } from '../errors.ts';
import type { JsonTransport } from '../transport.ts';
import type { ProviderResult, ProviderSearchRequest, SearchProvider } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  assertSearchStatus,
  isRecord,
  malformedSearchResponse,
  normalizedText,
  resolveEndpointPath,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_ZHIPU_SEARCH_URL = 'https://open.bigmodel.cn/api/paas/v4/web_search';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const resultSchema = z.object({
  title: z.string().optional(),
  link: z.string().optional(),
  url: z.string().optional(),
  content: z.string().optional(),
  description: z.string().optional(),
  snippet: z.string().optional(),
  publish_date: z.string().optional(),
  published_date: z.string().optional(),
}).passthrough();
const responseSchema = z.object({ search_result: z.array(resultSchema) }).passthrough();

export interface ZhipuProviderOptions {
  apiKey: string;
  transport: JsonTransport;
  baseUrl?: string;
  clock?: () => Date;
}

export class ZhipuSearchProvider implements SearchProvider {
  readonly name = 'zhipu' as const;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly authorization: string;

  constructor(private readonly options: ZhipuProviderOptions) {
    this.endpoint = options.baseUrl === undefined
      ? DEFAULT_ZHIPU_SEARCH_URL
      : resolveEndpointPath(options.baseUrl, '/paas/v4/web_search');
    this.authorization = `Bearer ${options.apiKey}`;
    this.redactions = [options.apiKey, this.authorization, encodeURIComponent(options.apiKey), ...(options.baseUrl === undefined ? [] : [options.baseUrl, this.endpoint])];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Authorization: this.authorization, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: { search_query: request.query, search_engine: 'search_std', search_intent: false, count: Math.min(50, Math.max(1, request.limit)) },
        response_type: 'json',
        max_response_bytes: MAX_RESPONSE_BYTES,
        redirect: 'manual',
        signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      assertNoBusinessError(response.body, this.name);
      const parsed = responseSchema.safeParse(response.body);
      if (!parsed.success) throw malformedSearchResponse(this.name, parsed.error);
      const results: ProviderResult[] = [];
      for (const item of parsed.data.search_result) {
        const url = normalizeUrl((item.link ?? item.url ?? '').trim());
        if (url === undefined) continue;
        const title = normalizedText(item.title);
        const snippet = normalizedText(item.content ?? item.description ?? item.snippet);
        const publishedAt = normalizedText(item.publish_date ?? item.published_date);
        results.push({ title, url, ...(snippet === '' ? {} : { snippet }), ...(publishedAt === '' ? {} : { published_at: publishedAt }) });
        if (results.length >= request.limit) break;
      }
      return results;
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

function assertNoBusinessError(body: unknown, provider: string): void {
  if (!isRecord(body)) return;
  const error = normalizedText(body['error'] ?? body['message']);
  const code = body['code'];
  if (error !== '' || (code !== undefined && code !== 0 && code !== 200 && code !== '0' && code !== '200')) {
    throw new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} request was rejected by the upstream service.`, false, provider);
  }
}
