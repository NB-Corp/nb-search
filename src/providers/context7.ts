import { z } from 'zod';

import { NbSearchError } from '../errors.ts';
import type { JsonTransport } from '../transport.ts';
import type { JsonValue, QueryExecutionRequest, QueryProvider, QueryProviderValue } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import {
  assertSearchStatus,
  isRecord,
  malformedSearchResponse,
  normalizedText,
  resolveEndpointPath,
  validateEndpointBaseUrl,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_CONTEXT7_BASE_URL = 'https://context7.com';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const librarySchema = z.object({
  id: z.string().trim().min(1),
  title: z.string(),
  description: z.string(),
}).passthrough();
const librarySearchSchema = z.object({ results: z.array(librarySchema) }).passthrough();
const codeSnippetSchema = z.object({
  codeTitle: z.string(),
  codeDescription: z.string(),
  codeLanguage: z.string(),
  codeId: z.string(),
  codeList: z.array(z.object({ language: z.string(), code: z.string() }).passthrough()),
}).passthrough();
const infoSnippetSchema = z.object({
  pageId: z.string().optional(),
  breadcrumb: z.string().optional(),
  content: z.string(),
}).passthrough();
const contextSchema = z.object({
  codeSnippets: z.array(codeSnippetSchema),
  infoSnippets: z.array(infoSnippetSchema),
}).passthrough();

export interface Context7ProviderOptions {
  apiKey?: string;
  transport: JsonTransport;
  baseUrl?: string;
  clock?: () => Date;
}

export class Context7DocsProvider implements QueryProvider {
  readonly name = 'context7' as const;
  readonly redactions: readonly string[];
  private readonly baseUrl: string;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(private readonly options: Context7ProviderOptions) {
    const validated = validateEndpointBaseUrl(options.baseUrl ?? DEFAULT_CONTEXT7_BASE_URL, 'Context7 base URL');
    validated.pathname = validated.pathname.replace(/\/+$/, '');
    this.baseUrl = validated.toString();
    const authorization = options.apiKey === undefined ? undefined : `Bearer ${options.apiKey}`;
    this.headers = {
      Accept: 'application/json',
      'X-Context7-Source': 'nb-search',
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    };
    this.redactions = options.apiKey === undefined ? [] : [options.apiKey, authorization!, encodeURIComponent(options.apiKey)];
  }

  async execute(request: QueryExecutionRequest): Promise<QueryProviderValue> {
    try {
      const searchUrl = new URL(resolveEndpointPath(this.baseUrl, '/api/v2/libs/search'));
      // The unified lane query doubles as the required library name and the relevance-ranking query.
      searchUrl.searchParams.set('libraryName', request.query);
      searchUrl.searchParams.set('query', request.query);
      const searchResponse = await this.options.transport.send<unknown>({
        url: searchUrl.toString(), method: 'GET', headers: this.headers, response_type: 'json',
        max_response_bytes: MAX_RESPONSE_BYTES, ...(this.options.apiKey === undefined ? {} : { redirect: 'manual' as const }), signal: request.signal,
      });
      assertSearchStatus(searchResponse.status, this.name, searchResponse.headers, this.options.clock, searchResponse.body);
      assertNoBusinessError(searchResponse.body, this.name);
      const searched = librarySearchSchema.safeParse(searchResponse.body);
      if (!searched.success) throw malformedSearchResponse(this.name, searched.error);
      const selected = searched.data.results[0];
      if (selected === undefined) return typed({ library: null, content: '' });

      const contextUrl = new URL(resolveEndpointPath(this.baseUrl, '/api/v2/context'));
      contextUrl.searchParams.set('libraryId', selected.id);
      contextUrl.searchParams.set('query', request.query);
      contextUrl.searchParams.set('type', 'json');
      const contextResponse = await this.options.transport.send<unknown>({
        url: contextUrl.toString(), method: 'GET', headers: this.headers, response_type: 'json',
        max_response_bytes: MAX_RESPONSE_BYTES, ...(this.options.apiKey === undefined ? {} : { redirect: 'manual' as const }), signal: request.signal,
      });
      assertSearchStatus(contextResponse.status, this.name, contextResponse.headers, this.options.clock, contextResponse.body);
      assertNoBusinessError(contextResponse.body, this.name);
      const parsed = contextSchema.safeParse(contextResponse.body);
      if (!parsed.success) throw malformedSearchResponse(this.name, parsed.error);
      const sources = projectSources(parsed.data);
      return typed({
        library: { id: selected.id, title: selected.title.trim(), description: selected.description.trim() },
        content: renderContext(parsed.data),
        ...(sources.length === 0 ? {} : { sources }),
      });
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

function renderContext(value: z.infer<typeof contextSchema>): string {
  const sections: string[] = [];
  for (const snippet of value.codeSnippets) {
    const heading = snippet.codeTitle.trim();
    const description = snippet.codeDescription.trim();
    const blocks = snippet.codeList.map((item) => `\`\`\`${item.language.trim()}\n${item.code.trim()}\n\`\`\``).join('\n\n');
    sections.push([heading === '' ? '' : `### ${heading}`, description, blocks].filter(Boolean).join('\n\n'));
  }
  for (const snippet of value.infoSnippets) {
    const heading = snippet.breadcrumb?.trim() ?? '';
    sections.push([heading === '' ? '' : `### ${heading}`, snippet.content.trim()].filter(Boolean).join('\n\n'));
  }
  return sections.filter(Boolean).join('\n\n---\n\n');
}

function projectSources(value: z.infer<typeof contextSchema>): Array<{ url: string; title?: string }> {
  const sources: Array<{ url: string; title?: string }> = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined, title: string | undefined): void => {
    if (candidate === undefined) return;
    const url = normalizeUrl(candidate);
    if (url === undefined || seen.has(url)) return;
    seen.add(url);
    const normalizedTitle = normalizedText(title);
    sources.push({ url, ...(normalizedTitle === '' ? {} : { title: normalizedTitle }) });
  };
  for (const snippet of value.codeSnippets) add(snippet.codeId, snippet.codeTitle);
  for (const snippet of value.infoSnippets) add(snippet.pageId, snippet.breadcrumb);
  return sources;
}

function typed(data: JsonValue): QueryProviderValue { return { channel: 'typed', data }; }
function assertNoBusinessError(body: unknown, provider: string): void {
  if (!isRecord(body)) return;
  const error = typeof body['error'] === 'string' ? body['error'].trim() : '';
  if (error !== '') throw new NbSearchError('PROVIDER_UNAVAILABLE', `${provider} request was rejected by the upstream service.`, false, provider);
}
