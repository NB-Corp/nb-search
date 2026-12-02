import { z } from 'zod';
import { NbSearchError } from './errors.ts';
import { BLOCKED_REQUEST_HEADERS } from './vendor/guarded-fetch/blocked-headers.ts';

export const HEADER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const CONTROL_CHAR_PATTERN = /[\r\n\0]/;
export const TEMPLATE_TOKEN_PATTERN = /\{\{([^}]*)\}\}/g;
export const HAS_TEMPLATE_TOKEN_PATTERN = /\{\{[^}]*\}\}/;
export const SEARCH_TEMPLATE_TOKENS: ReadonlySet<string> = new Set(['query', 'limit', 'freshness']);
export const FETCH_TEMPLATE_TOKENS: ReadonlySet<string> = new Set(['url', 'representation']);
export const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const EXTRA_RESTRICTED_HEADERS: ReadonlySet<string> = new Set(['content-length']);
export const REDIRECT_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'content-type',
  'pragma',
  'user-agent',
]);

export type PathSegment = { kind: 'prop'; key: string } | { kind: 'index'; index: number };

const pathSelectorSchema = z.union([
  z.string().trim().min(1).max(256),
  z.array(z.string().trim().min(1).max(256)).min(1).max(16),
]);

const headersRecordSchema = z.record(z.string().trim().min(1).max(128), z.string().max(4096));
const queryParamsSchema = z.record(
  z.string().min(1).max(128),
  z.union([z.string().max(4096), z.number().finite(), z.boolean()]),
);
const httpMethodSchema = z.enum(['GET', 'POST', 'PUT']);
const freshnessMapSchema = z.object({
  pd: z.string().min(1).max(128).optional(),
  pw: z.string().min(1).max(128).optional(),
  pm: z.string().min(1).max(128).optional(),
  py: z.string().min(1).max(128).optional(),
}).strict();

export const customHttpAuthSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('none'),
  }).strict(),
  z.object({
    mode: z.literal('bearer'),
  }).strict(),
  z.object({
    mode: z.literal('header'),
    header_name: z.string().trim().min(1).max(128),
    header_prefix: z.string().max(64).optional(),
  }).strict(),
  z.object({
    mode: z.literal('query'),
    query_param: z.string().trim().min(1).max(128),
  }).strict(),
]);

export const customHttpSearchResponseSchema = z.object({
  results_path: z.string().trim().min(1).max(256).optional(),
  url_path: pathSelectorSchema,
  title_path: pathSelectorSchema.optional(),
  snippet_path: pathSelectorSchema.optional(),
  content_path: pathSelectorSchema.optional(),
  published_at_path: pathSelectorSchema.optional(),
  site_name_path: pathSelectorSchema.optional(),
  url_prefix: z.string().trim().min(1).max(2048).optional(),
}).strict();

export const customHttpSearchOperationSchema = z.object({
  method: httpMethodSchema,
  url: z.string().trim().min(1).max(2048).optional(),
  path: z.string().trim().min(1).max(512).optional(),
  headers: headersRecordSchema.optional(),
  query: queryParamsSchema.optional(),
  body: z.json().optional(),
  freshness_map: freshnessMapSchema.optional(),
  response: customHttpSearchResponseSchema,
}).strict();

export const customHttpFetchResponseSchema = z.object({
  content_path: pathSelectorSchema.optional(),
  title_path: pathSelectorSchema.optional(),
  final_url_path: pathSelectorSchema.optional(),
  content_type_path: pathSelectorSchema.optional(),
  error_path: pathSelectorSchema.optional(),
}).strict();

export const customHttpFetchOperationSchema = z.object({
  method: httpMethodSchema,
  url: z.string().trim().min(1).max(2048).optional(),
  path: z.string().trim().min(1).max(512).optional(),
  headers: headersRecordSchema.optional(),
  query: queryParamsSchema.optional(),
  body: z.json().optional(),
  response_format: z.enum(['json', 'text']).optional(),
  response: customHttpFetchResponseSchema.optional(),
}).strict();

export const customHttpOptionsSchema = z.object({
  auth: customHttpAuthSchema.optional(),
  headers: headersRecordSchema.optional(),
  allow_private_network: z.boolean().optional(),
  follow_redirects: z.boolean().optional(),
  search: customHttpSearchOperationSchema.optional(),
  fetch: customHttpFetchOperationSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const auth = value.auth ?? { mode: 'none' as const };
  if (auth.mode !== 'none' && value.follow_redirects === true) {
    ctx.addIssue({
      code: 'custom',
      path: ['follow_redirects'],
      message: 'follow_redirects cannot be true when auth is configured.',
    });
  }
  if (auth.mode === 'header') {
    validateHeaderNameIssue(auth.header_name, ['auth', 'header_name'], ctx);
    if (auth.header_prefix !== undefined && CONTROL_CHAR_PATTERN.test(auth.header_prefix)) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth', 'header_prefix'],
        message: 'header_prefix must not contain control characters.',
      });
    }
  } else if (auth.mode === 'query') {
    if (CONTROL_CHAR_PATTERN.test(auth.query_param) || /\s/.test(auth.query_param)) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth', 'query_param'],
        message: 'query_param must not contain whitespace or control characters.',
      });
    }
  }

  if (value.headers !== undefined) {
    validateStaticHeadersIssue(value.headers, ['headers'], ctx, undefined, value.follow_redirects === true);
  }

  if (value.search !== undefined) {
    validateOperationIssue(value.search, 'search', SEARCH_TEMPLATE_TOKENS, ['search'], ctx, value.follow_redirects === true);
    const resp = value.search.response;
    if (resp.results_path !== undefined) validatePathSelectorIssue(resp.results_path, ['search', 'response', 'results_path'], ctx);
    validatePathSelectorIssue(resp.url_path, ['search', 'response', 'url_path'], ctx);
    if (resp.title_path !== undefined) validatePathSelectorIssue(resp.title_path, ['search', 'response', 'title_path'], ctx);
    if (resp.snippet_path !== undefined) validatePathSelectorIssue(resp.snippet_path, ['search', 'response', 'snippet_path'], ctx);
    if (resp.content_path !== undefined) validatePathSelectorIssue(resp.content_path, ['search', 'response', 'content_path'], ctx);
    if (resp.published_at_path !== undefined) validatePathSelectorIssue(resp.published_at_path, ['search', 'response', 'published_at_path'], ctx);
    if (resp.site_name_path !== undefined) validatePathSelectorIssue(resp.site_name_path, ['search', 'response', 'site_name_path'], ctx);
    if (resp.url_prefix !== undefined) {
      if (!isValidHttpBaseUrl(resp.url_prefix)) {
        ctx.addIssue({
          code: 'custom',
          path: ['search', 'response', 'url_prefix'],
          message: 'url_prefix must be an HTTP(S) URL without user info, query, or fragment.',
        });
      }
    }
  }

  if (value.fetch !== undefined) {
    validateOperationIssue(value.fetch, 'fetch', FETCH_TEMPLATE_TOKENS, ['fetch'], ctx, value.follow_redirects === true);
    const format = value.fetch.response_format ?? 'json';
    const resp = value.fetch.response;
    if (format === 'json' && resp?.content_path === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['fetch', 'response', 'content_path'],
        message: 'fetch.response.content_path is required when response_format is "json".',
      });
    }
    if (resp?.content_path !== undefined) validatePathSelectorIssue(resp.content_path, ['fetch', 'response', 'content_path'], ctx);
    if (resp?.title_path !== undefined) validatePathSelectorIssue(resp.title_path, ['fetch', 'response', 'title_path'], ctx);
    if (resp?.final_url_path !== undefined) validatePathSelectorIssue(resp.final_url_path, ['fetch', 'response', 'final_url_path'], ctx);
    if (resp?.content_type_path !== undefined) validatePathSelectorIssue(resp.content_type_path, ['fetch', 'response', 'content_type_path'], ctx);
    if (resp?.error_path !== undefined) validatePathSelectorIssue(resp.error_path, ['fetch', 'response', 'error_path'], ctx);
  }
});

export type CustomHttpAuthConfig = z.infer<typeof customHttpAuthSchema>;
export type CustomHttpSearchOperationConfig = z.infer<typeof customHttpSearchOperationSchema>;
export type CustomHttpFetchOperationConfig = z.infer<typeof customHttpFetchOperationSchema>;
export type CustomHttpOptionsInput = z.infer<typeof customHttpOptionsSchema>;

export interface CustomHttpOptions {
  auth: CustomHttpAuthConfig;
  headers: Readonly<Record<string, string>>;
  allow_private_network: boolean;
  follow_redirects: boolean;
  search?: CustomHttpSearchOperationConfig;
  fetch?: CustomHttpFetchOperationConfig;
}

export function getCustomHttpOptionsJsonSchema(): Record<string, unknown> {
  const base = z.toJSONSchema(customHttpOptionsSchema) as Record<string, unknown>;
  const operationConstraints = [
    {
      if: { properties: { method: { const: 'GET' } }, required: ['method'] },
      then: { not: { required: ['body'] } },
    },
    {
      not: { required: ['url', 'path'] },
    },
  ];
  const props = base['properties'];
  if (isPlainRecord(props)) {
    if (isPlainRecord(props['search'])) {
      props['search'] = { ...props['search'], allOf: operationConstraints };
    }
    if (isPlainRecord(props['fetch'])) {
      props['fetch'] = {
        ...props['fetch'],
        allOf: [
          ...operationConstraints,
          {
            if: {
              anyOf: [
                { not: { required: ['response_format'] } },
                { properties: { response_format: { const: 'json' } }, required: ['response_format'] },
              ],
            },
            then: {
              required: ['response'],
              properties: { response: { required: ['content_path'] } },
            },
          },
        ],
      };
    }
  }
  return {
    ...base,
    allOf: [
      {
        if: {
          properties: { auth: { properties: { mode: { enum: ['bearer', 'header', 'query'] } }, required: ['mode'] } },
          required: ['auth'],
        },
        then: {
          properties: { follow_redirects: { const: false } },
        },
      },
    ],
  };
}

export function parsePathSegments(path: string): readonly PathSegment[] {
  const trimmed = path.trim();
  if (trimmed === '') {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Response path must not be empty.');
  }
  if (trimmed === '$') return [];
  let cursor = 0;
  if (trimmed.startsWith('$')) {
    cursor = 1;
    if (trimmed[cursor] === '.') cursor += 1;
    else if (trimmed[cursor] !== '[') {
      throw new NbSearchError('CONFIGURATION_ERROR', `Invalid response path "${path}".`);
    }
  }

  const segments: PathSegment[] = [];
  while (cursor < trimmed.length) {
    const ch = trimmed[cursor]!;
    if (ch === '.') {
      throw new NbSearchError('CONFIGURATION_ERROR', `Invalid empty segment in response path "${path}".`);
    }
    if (ch === '[') {
      const close = trimmed.indexOf(']', cursor + 1);
      if (close === -1) {
        throw new NbSearchError('CONFIGURATION_ERROR', `Unclosed array index in response path "${path}".`);
      }
      const rawIndex = trimmed.slice(cursor + 1, close);
      if (!/^(0|[1-9][0-9]*)$/.test(rawIndex)) {
        throw new NbSearchError('CONFIGURATION_ERROR', `Invalid array index "[${rawIndex}]" in response path "${path}".`);
      }
      segments.push({ kind: 'index', index: Number.parseInt(rawIndex, 10) });
      cursor = close + 1;
      if (cursor < trimmed.length) {
        if (trimmed[cursor] === '.') {
          cursor += 1;
          if (cursor === trimmed.length) {
            throw new NbSearchError('CONFIGURATION_ERROR', `Trailing dot in response path "${path}".`);
          }
        } else if (trimmed[cursor] !== '[') {
          throw new NbSearchError('CONFIGURATION_ERROR', `Unexpected token after "]" in response path "${path}".`);
        }
      }
      continue;
    }

    let end = cursor;
    while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[' && trimmed[end] !== ']') {
      end += 1;
    }
    if (end === cursor || trimmed[end] === ']') {
      throw new NbSearchError('CONFIGURATION_ERROR', `Invalid property segment in response path "${path}".`);
    }
    const key = trimmed.slice(cursor, end);
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
      throw new NbSearchError('CONFIGURATION_ERROR', `Forbidden path segment "${key}" in response path "${path}".`);
    }
    segments.push({ kind: 'prop', key });
    cursor = end;
    if (cursor < trimmed.length && trimmed[cursor] === '.') {
      cursor += 1;
      if (cursor === trimmed.length) {
        throw new NbSearchError('CONFIGURATION_ERROR', `Trailing dot in response path "${path}".`);
      }
    }
  }

  return segments;
}

export function splitUrlOriginAndRemainder(
  template: string,
): { rawScheme: string; rawAuthority: string; remainder: string } | undefined {
  const schemeEnd = template.indexOf('://');
  if (schemeEnd <= 0) return undefined;
  const authorityStart = schemeEnd + 3;
  const afterScheme = template.slice(authorityStart);
  const boundaryOffset = afterScheme.search(/[/?#]/);
  const rawAuthority = boundaryOffset === -1 ? afterScheme : afterScheme.slice(0, boundaryOffset);
  const remainder = boundaryOffset === -1 ? '' : afterScheme.slice(boundaryOffset);
  return { rawScheme: template.slice(0, schemeEnd), rawAuthority, remainder };
}

export function splitNormalizedPathTemplate(rawPath: string): { segments: string[]; trailingSlash: boolean } {
  if (rawPath === '/') return { segments: [], trailingSlash: false };
  const trailingSlash = rawPath.endsWith('/');
  const body = trailingSlash ? rawPath.slice(1, -1) : rawPath.slice(1);
  if (body === '') return { segments: [], trailingSlash };
  return { segments: body.split('/'), trailingSlash };
}

export function isRestrictedHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    BLOCKED_REQUEST_HEADERS.has(lower)
    || EXTRA_RESTRICTED_HEADERS.has(lower)
    || lower.startsWith('proxy-')
    || lower.startsWith('x-forwarded-')
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidHttpBaseUrl(raw: string): boolean {
  if (raw.length < 1 || raw.length > 2048 || raw !== raw.trim()) return false;
  try {
    const url = new URL(raw);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:')
      && url.hostname !== ''
      && url.username === ''
      && url.password === ''
      && url.search === ''
      && url.hash === ''
    );
  } catch {
    return false;
  }
}

function validateHeaderNameIssue(
  name: string,
  path: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  if (!HEADER_TOKEN_PATTERN.test(name)) {
    ctx.addIssue({ code: 'custom', path, message: `Invalid HTTP header name "${name}".` });
    return;
  }
  if (isRestrictedHeaderName(name)) {
    ctx.addIssue({ code: 'custom', path, message: `Restricted HTTP header "${name}" is not allowed.` });
  }
}

function validateStaticHeadersIssue(
  headers: Readonly<Record<string, string>>,
  basePath: (string | number)[],
  ctx: z.RefinementCtx,
  allowedTokens?: ReadonlySet<string>,
  followRedirects = false,
): void {
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderNameIssue(name, [...basePath, name], ctx);
    const lower = name.toLowerCase();
    if (followRedirects && !REDIRECT_SAFE_HEADERS.has(lower)) {
      ctx.addIssue({
        code: 'custom',
        path: [...basePath, name],
        message: `Custom header "${name}" cannot be combined with follow_redirects=true.`,
      });
    }
    if (seen.has(lower)) {
      ctx.addIssue({
        code: 'custom',
        path: [...basePath, name],
        message: `Duplicate HTTP header "${name}" (case-insensitive).`,
      });
    }
    seen.add(lower);
    if (CONTROL_CHAR_PATTERN.test(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [...basePath, name],
        message: `Header value for "${name}" must not contain control characters.`,
      });
    }
    if (allowedTokens !== undefined) {
      validateTemplateTokensInString(value, allowedTokens, [...basePath, name], ctx);
    } else if (HAS_TEMPLATE_TOKEN_PATTERN.test(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [...basePath, name],
        message: 'Top-level headers must be static and must not contain template tokens.',
      });
    }
  }
}

function validateOperationIssue(
  operation: {
    method: 'GET' | 'POST' | 'PUT';
    url?: string;
    path?: string;
    headers?: Readonly<Record<string, string>>;
    query?: Readonly<Record<string, string | number | boolean>>;
    body?: unknown;
  },
  kind: 'search' | 'fetch',
  allowedTokens: ReadonlySet<string>,
  basePath: (string | number)[],
  ctx: z.RefinementCtx,
  followRedirects = false,
): void {
  if (operation.method === 'GET' && operation.body !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: [...basePath, 'body'],
      message: `${kind} GET requests must not specify a body.`,
    });
  }
  if (operation.url !== undefined && operation.path !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: [...basePath, 'path'],
      message: `${kind} operation must not specify both url and path.`,
    });
  }
  if (operation.url !== undefined) {
    validateTemplateTokensInString(operation.url, allowedTokens, [...basePath, 'url'], ctx);
    try {
      const split = splitUrlOriginAndRemainder(operation.url);
      if (split !== undefined && (split.rawScheme.includes('{{') || split.rawAuthority.includes('{{'))) {
        ctx.addIssue({
          code: 'custom',
          path: [...basePath, 'url'],
          message: 'Template tokens are not allowed in URL protocol or host.',
        });
      } else {
        const probe = new URL(operation.url.replace(TEMPLATE_TOKEN_PATTERN, 'placeholder'));
        assertOperationUrlParts(probe);
        if (split !== undefined) {
          const queryIdx = split.remainder.indexOf('?');
          const rawPath = queryIdx === -1 ? split.remainder : split.remainder.slice(0, queryIdx);
          if (rawPath !== '' && rawPath !== '/') {
            validateUrlPathSegments(rawPath, [...basePath, 'url'], ctx);
          }
        }
      }
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: [...basePath, 'url'],
        message: `${kind}.url must be a valid HTTP(S) URL without user info or fragment.`,
      });
    }
  }
  if (operation.path !== undefined) {
    validateTemplateTokensInString(operation.path, allowedTokens, [...basePath, 'path'], ctx);
    validateOperationPathTemplate(operation.path, [...basePath, 'path'], ctx);
  }
  if (operation.headers !== undefined) {
    validateStaticHeadersIssue(operation.headers, [...basePath, 'headers'], ctx, allowedTokens, followRedirects);
  }
  if (operation.query !== undefined) {
    for (const [key, value] of Object.entries(operation.query)) {
      if (typeof value === 'string') {
        validateTemplateTokensInString(value, allowedTokens, [...basePath, 'query', key], ctx);
      }
    }
  }
  if (operation.body !== undefined) {
    validateTemplateTokensInJson(operation.body, allowedTokens, [...basePath, 'body'], ctx);
  }
}

export function assertOperationUrlParts(url: URL): void {
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.hostname === ''
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
  ) {
    throw new NbSearchError('CONFIGURATION_ERROR', 'Operation URL must be HTTP(S) without user info or fragment.');
  }
}

function validateUrlPathSegments(
  rawPath: string,
  issuePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('\\') || CONTROL_CHAR_PATTERN.test(rawPath)) {
    ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation URL path contains forbidden characters.' });
    return;
  }
  const { segments } = splitNormalizedPathTemplate(rawPath);
  if (segments.length === 0) return;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation URL path must not contain empty, ".", or ".." segments.' });
      return;
    }
    if (!segment.includes('{{')) {
      try {
        const decoded = decodeURIComponent(segment);
        if (decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
          ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation URL path contains an invalid segment.' });
          return;
        }
      } catch {
        ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation URL path has invalid percent-encoding.' });
        return;
      }
    }
  }
}

function validateOperationPathTemplate(
  rawPath: string,
  issuePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  if (rawPath === '/') return;
  if (
    !rawPath.startsWith('/')
    || rawPath.startsWith('//')
    || rawPath.endsWith('/')
    || rawPath.includes('?')
    || rawPath.includes('#')
    || rawPath.includes('\\')
    || CONTROL_CHAR_PATTERN.test(rawPath)
  ) {
    ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation path must be a normalized path starting with "/".' });
    return;
  }
  for (const segment of rawPath.slice(1).split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation path must not contain empty, ".", or ".." segments.' });
      return;
    }
    if (!segment.includes('{{')) {
      try {
        const decoded = decodeURIComponent(segment);
        if (decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
          ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation path contains an invalid segment.' });
          return;
        }
      } catch {
        ctx.addIssue({ code: 'custom', path: issuePath, message: 'Operation path has invalid percent-encoding.' });
        return;
      }
    }
  }
}

function validateTemplateTokensInString(
  value: string,
  allowedTokens: ReadonlySet<string>,
  issuePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_TOKEN_PATTERN.exec(value)) !== null) {
    const token = match[1] ?? '';
    if (!allowedTokens.has(token)) {
      ctx.addIssue({
        code: 'custom',
        path: issuePath,
        message: `Unsupported template token "{{${token}}}".`,
      });
    }
  }
}

function validateTemplateTokensInJson(
  node: unknown,
  allowedTokens: ReadonlySet<string>,
  issuePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  if (typeof node === 'string') {
    validateTemplateTokensInString(node, allowedTokens, issuePath, ctx);
    return;
  }
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      validateTemplateTokensInJson(item, allowedTokens, [...issuePath, index], ctx);
    }
    return;
  }
  if (isPlainRecord(node)) {
    for (const [key, item] of Object.entries(node)) {
      validateTemplateTokensInJson(item, allowedTokens, [...issuePath, key], ctx);
    }
  }
}

function validatePathSelectorIssue(
  selector: string | readonly string[],
  issuePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  const candidates = typeof selector === 'string' ? [selector] : selector;
  for (const [index, candidate] of candidates.entries()) {
    try {
      parsePathSegments(candidate);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: typeof selector === 'string' ? issuePath : [...issuePath, index],
        message: error instanceof Error ? error.message : 'Invalid response path.',
      });
    }
  }
}
