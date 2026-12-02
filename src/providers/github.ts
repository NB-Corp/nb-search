import { z } from 'zod';

import type { JsonTransport } from '../transport.ts';
import type { ProviderResult, ProviderSearchRequest, SearchProvider } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  assertSearchStatus,
  malformedSearchResponse,
  normalizedText,
  wrapProviderError,
} from './http-adapter.ts';

export const GITHUB_REPOSITORY_SEARCH_URL = 'https://api.github.com/search/repositories';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const itemSchema = z.object({
  full_name: z.string(),
  html_url: z.string(),
  description: z.string().nullable(),
  updated_at: z.string(),
}).passthrough();
const responseSchema = z.object({ items: z.array(itemSchema) }).passthrough();

export interface GitHubProviderOptions {
  token?: string;
  transport: JsonTransport;
  clock?: () => Date;
}

export class GitHubRepositoriesProvider implements SearchProvider {
  readonly name = 'github' as const;
  readonly redactions: readonly string[];
  private readonly headers: Readonly<Record<string, string>>;

  constructor(private readonly options: GitHubProviderOptions) {
    const authorization = options.token === undefined ? undefined : `Bearer ${options.token}`;
    this.headers = {
      Accept: 'application/vnd.github+json',
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    };
    this.redactions = options.token === undefined ? [] : [options.token, authorization!, encodeURIComponent(options.token)];
  }

  async search(request: ProviderSearchRequest): Promise<readonly ProviderResult[]> {
    try {
      const url = new URL(GITHUB_REPOSITORY_SEARCH_URL);
      url.searchParams.set('q', request.query);
      const response = await this.options.transport.send<unknown>({
        url: url.toString(), method: 'GET', headers: this.headers, response_type: 'json',
        max_response_bytes: MAX_RESPONSE_BYTES, ...(this.options.token === undefined ? {} : { redirect: 'manual' as const }), signal: request.signal,
      });
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      const parsed = responseSchema.safeParse(response.body);
      if (!parsed.success) throw malformedSearchResponse(this.name, parsed.error);
      const results: ProviderResult[] = [];
      for (const item of parsed.data.items) {
        const normalized = normalizeUrl(item.html_url);
        if (normalized === undefined) continue;
        const snippet = normalizedText(item.description);
        const publishedAt = item.updated_at.trim();
        results.push({
          title: normalizedText(item.full_name),
          url: normalized,
          ...(snippet === '' ? {} : { snippet }),
          ...(publishedAt === '' ? {} : { published_at: publishedAt }),
        });
        if (results.length >= request.limit) break;
      }
      return results;
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}
