import { NbSearchError } from '../errors.ts';
import { RELAY_RESPONSE_MAX_BYTES } from '../relay-parser.ts';
import { ResponseLimitError, type JsonTransport } from '../transport.ts';
import type { CredentialSlotId, ProviderInstanceId, QueryExecutionRequest } from '../types.ts';
import { normalizeUrl } from '../url.ts';
import { validateGrokModel } from '../providers.ts';
import {
  assertSearchStatus,
  isRecord,
  validateEndpointBaseUrl,
  wrapProviderError,
} from './http-adapter.ts';

export const DEFAULT_GROK_RESPONSES_URL = 'https://api.x.ai/v1/responses';
export const DEFAULT_GROK_MODEL = 'grok-4.1-fast';
export type GrokResponsesTool = 'web_search' | 'x_search';
export interface GrokSynthesisSource { url: string }
export interface GrokSynthesisResult { answer: string; sources: readonly GrokSynthesisSource[] }
export interface GrokResponsesProviderOptions {
  apiKey: string;
  transport: JsonTransport;
  model: string;
  tool: GrokResponsesTool;
  baseUrl?: string;
  providerInstanceId?: ProviderInstanceId;
  credentialSlotId?: CredentialSlotId;
  clock?: () => Date;
}

export class GrokResponsesProvider {
  readonly name = 'grok' as const;
  readonly provider_id = 'grok' as const;
  readonly provider_instance_id: string;
  readonly credential_slot_id?: string;
  readonly redactions: readonly string[];
  private readonly endpoint: string;
  private readonly authorization: string;

  constructor(private readonly options: GrokResponsesProviderOptions) {
    validateGrokModel(options.model);
    this.provider_instance_id = options.providerInstanceId ?? 'grok.default';
    this.credential_slot_id = options.credentialSlotId;
    this.endpoint = resolveGrokResponsesUrl(options.baseUrl ?? DEFAULT_GROK_RESPONSES_URL);
    this.authorization = `Bearer ${options.apiKey}`;
    this.redactions = [options.apiKey, encodeURIComponent(options.apiKey), ...(options.baseUrl === undefined ? [] : [options.baseUrl]), this.endpoint, this.authorization];
  }

  async synthesize(request: QueryExecutionRequest): Promise<GrokSynthesisResult> {
    try {
      const response = await this.options.transport.send<unknown>({
        url: this.endpoint,
        method: 'POST',
        headers: { Authorization: this.authorization, 'Content-Type': 'application/json' },
        body: {
          model: this.options.model,
          input: request.query,
          stream: false,
          store: false,
          tools: [{ type: this.options.tool }],
          // Aligned with the official WebSearchClient grounding parameters; x_search keeps xAI defaults.
          ...(this.options.tool === 'web_search' ? { temperature: 0.1, top_p: 0.95, max_output_tokens: 8192 } : {}),
        },
        response_type: 'json',
        max_response_bytes: RELAY_RESPONSE_MAX_BYTES,
        redirect: 'manual',
        signal: request.signal,
      });
      if (request.signal.aborted) throw request.signal.reason;
      assertSearchStatus(response.status, this.name, response.headers, this.options.clock, response.body);
      return parseGrokResponses(response.body);
    } catch (error) {
      if (request.signal.aborted) throw error;
      if (error instanceof ResponseLimitError) throw malformedGrokResponsesError(error);
      throw wrapProviderError(error, this.name, this.redactions);
    }
  }
}

export function resolveGrokResponsesUrl(value: string): string {
  const url = validateEndpointBaseUrl(value, 'Grok Responses base URL');
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/responses')) url.pathname = path.endsWith('/v1') ? `${path}/responses` : `${path}/v1/responses`;
  else url.pathname = path;
  return url.toString();
}

export function parseGrokResponses(value: unknown): GrokSynthesisResult {
  if (!isRecord(value) || !Array.isArray(value['output'])) throw malformedGrokResponsesError();
  const answerParts: string[] = [];
  const sources: GrokSynthesisSource[] = [];
  const seen = new Set<string>();
  for (const output of value['output']) {
    if (!isRecord(output)) throw malformedGrokResponsesError();
    const content = output['content'];
    if (content === undefined || content === null) continue;
    if (!Array.isArray(content)) throw malformedGrokResponsesError();
    for (const item of content) {
      if (!isRecord(item)) throw malformedGrokResponsesError();
      if (item['type'] !== 'output_text') continue;
      if (typeof item['text'] !== 'string') throw malformedGrokResponsesError();
      const text = item['text'].trim();
      if (text !== '') answerParts.push(text);
      const annotations = item['annotations'];
      if (annotations === undefined || annotations === null) continue;
      if (!Array.isArray(annotations)) throw malformedGrokResponsesError();
      for (const annotation of annotations) {
        if (!isRecord(annotation) || annotation['type'] !== 'url_citation' || typeof annotation['url'] !== 'string') continue;
        const url = normalizeUrl(annotation['url']);
        if (url === undefined || seen.has(url)) continue;
        seen.add(url);
        sources.push({ url });
      }
    }
  }
  if (answerParts.length === 0) throw new NbSearchError('PROVIDER_UNAVAILABLE', 'grok returned no output text.', false, 'grok');
  return { answer: answerParts.join('\n\n'), sources };
}

function malformedGrokResponsesError(cause?: unknown): NbSearchError {
  return new NbSearchError('PROVIDER_UNAVAILABLE', 'grok returned malformed Responses content.', false, 'grok', { cause });
}
