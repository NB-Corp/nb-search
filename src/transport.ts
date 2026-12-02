import { NbSearchError } from './errors.ts';

export type AuthInjection =
  | { kind: 'header'; name: string; prefix?: string }
  | { kind: 'query'; param: string }
  | { kind: 'body'; field: string };

export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST' | 'PUT';
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
  response_type?: 'json' | 'text';
  max_response_bytes?: number;
  /** Manual requests must never follow redirects, including custom credential headers and POST bodies. */
  redirect?: 'manual' | 'follow';
  /** Optional upper bound on redirect hops when redirect === 'follow'. */
  max_redirects?: number;
  /** Internal credential injection descriptor consumed by KeyScheduler for key rotation and redaction. */
  auth_injection?: AuthInjection;
  signal: AbortSignal;
}
export interface HttpResponse<T = unknown> { status: number; body: T; headers?: Readonly<Record<string, string>> }
export interface HttpTransport { send<T = unknown>(request: HttpRequest): Promise<HttpResponse<T>> }
export type JsonRequest = HttpRequest;
export type JsonResponse<T = unknown> = HttpResponse<T>;
export type JsonTransport = HttpTransport;

export class ResponseLimitError extends Error {
  readonly kind = 'response-limit' as const;
  readonly retryable = false as const;
  constructor(readonly maximum: number) {
    super('Provider response exceeded the configured limit.');
    this.name = 'ResponseLimitError';
  }
}

export class FetchJsonTransport implements HttpTransport {
  async send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
    let response: Response;
    const boundedFollow = request.redirect === 'follow' && request.max_redirects !== undefined;
    try {
      if (boundedFollow) {
        response = await sendWithBoundedRedirects(request);
      } else {
        response = await fetch(request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.method === 'GET' || request.body === undefined ? {} : {
            body: typeof request.body === 'string' ? request.body : JSON.stringify(request.body),
          }),
          signal: request.signal,
          ...(request.redirect === undefined ? {} : { redirect: request.redirect }),
        });
      }
    } catch (error) {
      if (request.signal.aborted || error instanceof NbSearchError) throw error;
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Provider connection failed.', true, undefined, { cause: error });
    }
    if (request.redirect === 'manual' && response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Provider redirect was rejected.', false);
    }
    const headers = Object.fromEntries(response.headers.entries());
    const text = request.max_response_bytes === undefined
      ? await response.text()
      : await readBoundedText(response, request.max_response_bytes);
    if (request.response_type === 'text') return { status: response.status, body: text as T, headers };
    if (text.length === 0) return { status: response.status, body: {} as T, headers };
    try {
      return { status: response.status, body: JSON.parse(text) as T, headers };
    } catch (error) {
      if (response.status < 200 || response.status >= 300) return { status: response.status, body: {} as T, headers };
      throw new NbSearchError('PROVIDER_UNAVAILABLE', `Provider returned invalid JSON (HTTP ${String(response.status)}).`, true, undefined, { cause: error });
    }
  }
}

async function readBoundedText(response: Response, maximum: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maximum) {
      await response.body?.cancel().catch(() => undefined);
      throw new ResponseLimitError(maximum);
    }
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximum) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseLimitError(maximum);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

const CROSS_ORIGIN_SAFE_HEADERS = new Set(['accept', 'accept-language', 'cache-control', 'content-type', 'pragma', 'user-agent']);

async function sendWithBoundedRedirects(request: HttpRequest): Promise<Response> {
  const maxRedirects = Math.max(0, request.max_redirects ?? 0);
  let currentUrl = request.url;
  let method = request.method;
  let headers: Readonly<Record<string, string>> | undefined = request.headers;
  let body = request.method === 'GET' || request.body === undefined
    ? undefined
    : typeof request.body === 'string' ? request.body : JSON.stringify(request.body);

  for (let hops = 0; ; hops += 1) {
    const response = await fetch(currentUrl, {
      method,
      headers,
      ...(method === 'GET' || body === undefined ? {} : { body }),
      signal: request.signal,
      redirect: 'manual',
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    if (location === null) return response;
    await response.body?.cancel().catch(() => undefined);
    if (hops >= maxRedirects) {
      throw new NbSearchError('FETCH_HTTP_ERROR', 'The redirect limit was reached.', false, undefined, {
        data: { status: response.status, max_redirects: maxRedirects },
      });
    }
    const previous = new URL(currentUrl);
    const next = new URL(location, previous);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new NbSearchError('PROVIDER_UNAVAILABLE', 'Provider redirect target protocol is not supported.', false);
    }
    if (next.origin !== previous.origin && headers !== undefined) {
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())));
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
    currentUrl = next.toString();
  }
}
