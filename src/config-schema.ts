import { createHash } from 'node:crypto';
import { z } from 'zod';
import { NbSearchError } from './errors.ts';
import { BUILTIN_FETCH_ROUTE_RULES, fetchRoutingConfigSchema, type FetchRoutingConfig } from './fetch-routing-contracts.ts';
import type { FetchFileScope, FetchInputKind, FetchRepresentation, LaneCost, LaneLatency } from './types.ts';

export const CONFIG_SCHEMA_VERSION = '4' as const;
export type ProviderAuthMode = 'auto' | 'x-api-key' | 'bearer';
export type ConfigCompatMode = 'strict' | 'tolerant';
export interface ConfigurationWarning {
  code: 'UNKNOWN_PROVIDER' | 'UNKNOWN_LANE' | 'UNKNOWN_PIPELINE' | 'UNKNOWN_CONFIG_FIELD' | 'FALLBACK_SELECTED';
  path: string;
  target?: string;
  fallback?: string;
  message: string;
}
export interface ParseConfigurationOptions {
  compat?: ConfigCompatMode;
  warnings?: ConfigurationWarning[];
}
export function resultTtlSeconds(retentionHours: number): number { return Math.max(1, Math.round(retentionHours * 3600)); }
export interface ProviderInstanceConfig {
  provider_id: string;
  enabled: boolean;
  credential_slot_id?: string;
  base_url?: string;
  search_base_url?: string;
  fetch_base_url?: string;
  auth_mode?: ProviderAuthMode;
  search_auth_mode?: ProviderAuthMode;
  fetch_auth_mode?: ProviderAuthMode;
  key_strategy?: 'round-robin' | 'priority';
  balance_ttl_ms?: number;
  options: Readonly<Record<string, unknown>>;
}
export interface CredentialSlotConfig { provider_id: string; env: string }
export interface LaneConfig { provider_instance_id: string; operation_id: string; latency: LaneLatency; cost: LaneCost; evidence_groups?: readonly string[] }
export interface FetchChainConfig { input_kind: FetchInputKind; representation?: FetchRepresentation; pipelines: readonly string[] }
export interface DefaultsConfig { search_lane?: string; search_lane_fallbacks?: readonly string[]; fetch_chain?: readonly FetchChainConfig[] }
export interface PresetConfig { lanes: readonly string[] }
export interface FetchQualityConfig { min_content_chars: number; blocked_markers: readonly string[] }
export interface ExecutionConfig { max_provider_calls: number; max_concurrency: number; retry_count: number; search_timeout_ms: number; fetch_timeout_ms: number; max_inline_bytes: number; fetch: { max_source_bytes: number; max_response_bytes: number; max_content_chars: number; max_redirects: number; quality: FetchQualityConfig } }
export type ExecutionConfigPatch = Partial<Omit<ExecutionConfig, 'fetch' | 'search_timeout_ms'>> & { search_timeout_ms?: number | null; fetch?: (Partial<Omit<ExecutionConfig['fetch'], 'quality'>> & { quality?: Partial<FetchQualityConfig> | null }) | null };
export interface CanonicalConfig {
  schema_version: typeof CONFIG_SCHEMA_VERSION; home?: string; jobs_root?: string; retention_hours: number; log_level: 'error' | 'warn' | 'info' | 'debug';
  provider_instances: Readonly<Record<string, ProviderInstanceConfig>>; credential_slots: Readonly<Record<string, CredentialSlotConfig>>;
  lanes: Readonly<Record<string, LaneConfig>>; defaults: DefaultsConfig; presets: Readonly<Record<string, PresetConfig>>; fetch: { file_scopes: readonly FetchFileScope[]; routing?: FetchRoutingConfig }; execution: ExecutionConfig;
}
export interface ProviderInstancePatch {
  provider_id?: string;
  enabled?: boolean;
  credential_slot_id?: string | null;
  base_url?: string | null;
  search_base_url?: string | null;
  fetch_base_url?: string | null;
  auth_mode?: ProviderAuthMode | null;
  search_auth_mode?: ProviderAuthMode | null;
  fetch_auth_mode?: ProviderAuthMode | null;
  key_strategy?: 'round-robin' | 'priority' | null;
  balance_ttl_ms?: number | null;
  options?: Readonly<Record<string, unknown>> | null;
}
export interface CanonicalConfigPatch {
  schema_version?: typeof CONFIG_SCHEMA_VERSION | null; home?: string | null; jobs_root?: string | null; retention_hours?: number | null; log_level?: CanonicalConfig['log_level'] | null;
  provider_instances?: Readonly<Record<string, ProviderInstancePatch | null>> | null; credential_slots?: Readonly<Record<string, CredentialSlotConfig | null>> | null;
  lanes?: Readonly<Record<string, LaneConfig | null>> | null; defaults?: { search_lane?: string | null; search_lane_fallbacks?: readonly string[] | null; fetch_chain?: readonly FetchChainConfig[] | null } | null;
  presets?: Readonly<Record<string, PresetConfig | null>> | null; fetch?: { file_scopes?: readonly FetchFileScope[] | null; routing?: FetchRoutingConfig | null } | null; execution?: ExecutionConfigPatch | null;
}
const authModeSchema = z.enum(['auto', 'x-api-key', 'bearer']);
const providerInstanceSchema = z.object({
  provider_id: z.string().trim().min(1).max(128),
  enabled: z.boolean(),
  credential_slot_id: z.string().trim().min(1).max(256).optional(),
  base_url: z.string().url().optional(),
  search_base_url: z.string().url().optional(),
  fetch_base_url: z.string().url().optional(),
  auth_mode: authModeSchema.optional(),
  search_auth_mode: authModeSchema.optional(),
  fetch_auth_mode: authModeSchema.optional(),
  key_strategy: z.enum(['round-robin', 'priority']).optional(),
  balance_ttl_ms: z.number().int().min(60_000).max(86_400_000).optional(),
  options: z.record(z.string(), z.unknown()),
}).strict();
const providerInstancePatchSchema = z.object({
  provider_id: z.string().trim().min(1).max(128).optional(),
  enabled: z.boolean().optional(),
  credential_slot_id: z.string().trim().min(1).max(256).nullable().optional(),
  base_url: z.string().url().nullable().optional(),
  search_base_url: z.string().url().nullable().optional(),
  fetch_base_url: z.string().url().nullable().optional(),
  auth_mode: authModeSchema.nullable().optional(),
  search_auth_mode: authModeSchema.nullable().optional(),
  fetch_auth_mode: authModeSchema.nullable().optional(),
  key_strategy: z.enum(['round-robin', 'priority']).nullable().optional(),
  balance_ttl_ms: z.number().int().min(60_000).max(86_400_000).nullable().optional(),
  options: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();
const credentialSlotSchema = z.object({ provider_id: z.string().trim().min(1).max(128), env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }).strict();
const laneSchema = z.object({ provider_instance_id: z.string().trim().min(1).max(256), operation_id: z.string().trim().min(1).max(128), latency: z.enum(['fast', 'medium', 'slow']), cost: z.enum(['free', 'cheap', 'expensive']), evidence_groups: z.array(z.string().trim().min(1).max(128)).min(1).max(32).optional() }).strict();
const presetSchema = z.object({ lanes: z.array(z.string().trim().min(1).max(256)).min(1) }).strict().superRefine((value, context) => { if (new Set(value.lanes).size !== value.lanes.length) context.addIssue({ code: 'custom', path: ['lanes'], message: 'preset lanes must be unique' }); });
const fetchChainSchema = z.object({ input_kind: z.enum(['url', 'inline_text', 'inline_bytes', 'file']), representation: z.enum(['markdown', 'text']).optional(), pipelines: z.array(z.string().trim().min(1).max(256)).min(1) }).strict();
const fileScopeSchema = z.object({ id: z.string().trim().min(1).max(256), root: z.string().trim().min(1), media_types: z.array(z.string().trim().min(1).max(256)).min(1).optional(), canonical_target: z.string().min(1).optional(), approved_identity: z.object({ dev: z.string().regex(/^(0|[1-9][0-9]*)$/), ino: z.string().regex(/^[1-9][0-9]*$/) }).strict().optional() }).strict();
const fetchConfigSchema = z.object({ file_scopes: z.array(fileScopeSchema).max(64), routing: fetchRoutingConfigSchema.optional() }).strict().superRefine((value, context) => { if (new Set(value.file_scopes.map((item) => item.id)).size !== value.file_scopes.length) context.addIssue({ code: 'custom', path: ['file_scopes'], message: 'file scope ids must be unique' }); });
const qualitySchema = z.object({ min_content_chars: z.number().int().min(0).max(10_000_000), blocked_markers: z.array(z.string().min(1).max(256)).max(64) }).strict();
const fetchExecutionSchema = z.object({ max_source_bytes: z.number().int().min(1).max(64 * 1024 * 1024), max_response_bytes: z.number().int().min(1024).max(64 * 1024 * 1024), max_content_chars: z.number().int().min(256).max(10_000_000), max_redirects: z.number().int().min(0).max(20), quality: qualitySchema }).strict();
const executionSchema = z.object({ max_provider_calls: z.number().int().min(1).max(1024), max_concurrency: z.number().int().min(1).max(128), retry_count: z.number().int().min(0).max(9), search_timeout_ms: z.number().int().min(100).max(3_600_000), fetch_timeout_ms: z.number().int().min(100).max(120_000), max_inline_bytes: z.number().int().min(1024).max(16 * 1024 * 1024), fetch: fetchExecutionSchema }).strict();
const configSchema = z.object({
  schema_version: z.literal(CONFIG_SCHEMA_VERSION),
  home: z.string().trim().min(1).optional(),
  jobs_root: z.string().trim().min(1).optional(),
  retention_hours: z.number().positive().max(24 * 3650),
  log_level: z.enum(['error', 'warn', 'info', 'debug']),
  provider_instances: z.record(z.string().min(1), providerInstanceSchema),
  credential_slots: z.record(z.string().min(1), credentialSlotSchema),
  lanes: z.record(z.string().min(1), laneSchema),
  defaults: z.object({
    search_lane: z.string().min(1).optional(),
    search_lane_fallbacks: z.array(z.string().trim().min(1).max(256)).min(1).max(32).optional(),
    fetch_chain: z.array(fetchChainSchema).min(1).optional(),
  }).strict(),
  presets: z.record(z.string().min(1), presetSchema),
  fetch: fetchConfigSchema,
  execution: executionSchema,
}).strict().superRefine((value, context) => {
  for (const [id, instance] of Object.entries(value.provider_instances)) if (instance.credential_slot_id !== undefined) { const slot = value.credential_slots[instance.credential_slot_id]; if (slot === undefined) context.addIssue({ code: 'custom', path: ['provider_instances', id, 'credential_slot_id'], message: 'credential slot is not configured' }); else if (slot.provider_id !== instance.provider_id) context.addIssue({ code: 'custom', path: ['provider_instances', id, 'credential_slot_id'], message: 'credential slot provider does not match the provider instance' }); }
  for (const [id, lane] of Object.entries(value.lanes)) if (value.provider_instances[lane.provider_instance_id] === undefined) context.addIssue({ code: 'custom', path: ['lanes', id, 'provider_instance_id'], message: 'provider instance is not configured' });
  const routing = value.fetch.routing;
  for (const [ruleIndex, rule] of (routing?.rules ?? []).entries()) if ('pipelines' in rule.action) for (const [pipelineIndex, pipeline] of rule.action.pipelines.entries()) if (value.lanes[pipeline] === undefined) context.addIssue({ code: 'custom', path: ['fetch', 'routing', 'rules', ruleIndex, 'action', 'pipelines', pipelineIndex], message: 'route pipeline is not configured' });
  for (const [index, id] of (routing?.disabled_builtin_rules ?? []).entries()) if (!BUILTIN_FETCH_ROUTE_RULES.some((rule) => rule.id === id)) context.addIssue({ code: 'custom', path: ['fetch', 'routing', 'disabled_builtin_rules', index], message: 'unknown built-in rule id' });
  if (routing?.enabled !== false && routing?.builtin_enabled !== false && BUILTIN_FETCH_ROUTE_RULES.some((rule) => !routing?.disabled_builtin_rules?.includes(rule.id))) {
    const direct = value.lanes['direct.fetch'];
    if (direct === undefined || direct.operation_id !== 'fetch' || value.provider_instances[direct.provider_instance_id]?.provider_id !== 'direct-http') context.addIssue({ code: 'custom', path: ['fetch', 'routing', 'builtin_enabled'], message: 'built-in routes require direct.fetch bound to direct-http/fetch; disable the built-in package before rebinding it' });
  }
  if (value.defaults.search_lane !== undefined && value.lanes[value.defaults.search_lane] === undefined) context.addIssue({ code: 'custom', path: ['defaults', 'search_lane'], message: 'default lane is not configured' });
  for (const [chainIndex, chain] of (value.defaults.fetch_chain ?? []).entries()) for (const [pipelineIndex, pipeline] of chain.pipelines.entries()) if (value.lanes[pipeline] === undefined) context.addIssue({ code: 'custom', path: ['defaults', 'fetch_chain', chainIndex, 'pipelines', pipelineIndex], message: 'default pipeline is not configured' });
});
const patchQualitySchema = qualitySchema.partial().strict();
const patchFetchExecutionSchema = fetchExecutionSchema.partial().extend({ quality: patchQualitySchema.nullable().optional() }).strict();
const patchSchema = z.object({
  schema_version: z.literal(CONFIG_SCHEMA_VERSION).nullable().optional(),
  home: z.string().trim().min(1).nullable().optional(),
  jobs_root: z.string().trim().min(1).nullable().optional(),
  retention_hours: z.number().positive().max(24 * 3650).nullable().optional(),
  log_level: z.enum(['error', 'warn', 'info', 'debug']).nullable().optional(),
  provider_instances: z.record(z.string().min(1), providerInstancePatchSchema.nullable()).nullable().optional(),
  credential_slots: z.record(z.string().min(1), credentialSlotSchema.nullable()).nullable().optional(),
  lanes: z.record(z.string().min(1), laneSchema.nullable()).nullable().optional(),
  defaults: z.object({
    search_lane: z.string().min(1).nullable().optional(),
    search_lane_fallbacks: z.array(z.string().trim().min(1).max(256)).min(1).max(32).nullable().optional(),
    fetch_chain: z.array(fetchChainSchema).min(1).nullable().optional(),
  }).strict().nullable().optional(),
  presets: z.record(z.string().min(1), presetSchema.nullable()).nullable().optional(),
  fetch: z.object({ file_scopes: z.array(fileScopeSchema).max(64).nullable().optional(), routing: fetchRoutingConfigSchema.nullable().optional() }).strict().nullable().optional(),
  execution: executionSchema.partial().extend({ search_timeout_ms: z.number().int().min(100).max(3_600_000).nullable().optional(), fetch: patchFetchExecutionSchema.nullable().optional() }).strict().nullable().optional(),
}).strict();

const PATCH_ROOT_KEYS = new Set(['schema_version', 'home', 'jobs_root', 'retention_hours', 'log_level', 'provider_instances', 'credential_slots', 'lanes', 'defaults', 'presets', 'fetch', 'execution']);
const PROVIDER_INSTANCE_KEYS = new Set(['provider_id', 'enabled', 'credential_slot_id', 'base_url', 'search_base_url', 'fetch_base_url', 'auth_mode', 'search_auth_mode', 'fetch_auth_mode', 'key_strategy', 'balance_ttl_ms', 'options']);
const CREDENTIAL_SLOT_KEYS = new Set(['provider_id', 'env']);
const LANE_KEYS = new Set(['provider_instance_id', 'operation_id', 'latency', 'cost', 'evidence_groups']);
const DEFAULTS_KEYS = new Set(['search_lane', 'search_lane_fallbacks', 'fetch_chain']);
const FETCH_CHAIN_KEYS = new Set(['input_kind', 'representation', 'pipelines']);
const PRESET_KEYS = new Set(['lanes']);
const FETCH_KEYS = new Set(['file_scopes', 'routing']);
const FILE_SCOPE_KEYS = new Set(['id', 'root', 'media_types', 'canonical_target', 'approved_identity']);
const ROUTING_KEYS = new Set(['enabled', 'builtin_enabled', 'disabled_builtin_rules', 'rules']);
const EXECUTION_KEYS = new Set(['max_provider_calls', 'max_concurrency', 'retry_count', 'search_timeout_ms', 'fetch_timeout_ms', 'max_inline_bytes', 'fetch']);
const FETCH_EXECUTION_KEYS = new Set(['max_source_bytes', 'max_response_bytes', 'max_content_chars', 'max_redirects', 'quality']);
const QUALITY_KEYS = new Set(['min_content_chars', 'blocked_markers']);

export function parseConfigPatch(value: unknown, source: string, options: ParseConfigurationOptions = {}): CanonicalConfigPatch {
  const input = options.compat === 'tolerant' ? sanitizePatchTolerant(value, options.warnings ?? []) : value;
  const parsed = patchSchema.safeParse(input);
  if (!parsed.success) throw configurationError(source, parsed.error.issues);
  return parsed.data as CanonicalConfigPatch;
}

export function parseResolvedConfig(value: unknown, options: ParseConfigurationOptions = {}): CanonicalConfig {
  const input = options.compat === 'tolerant' ? sanitizeResolvedTolerant(value, options.warnings ?? []) : value;
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) throw configurationError('resolved configuration', parsed.error.issues);
  return parsed.data as CanonicalConfig;
}

export function stableFingerprint(value: unknown): string { return createHash('sha256').update(stableJson(value)).digest('hex'); }
export function stableJson(value: unknown): string { if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; if (value !== null && typeof value === 'object') { const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)); return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`; } return JSON.stringify(value) ?? 'null'; }
function configurationError(source: string, issues: readonly z.core.$ZodIssue[]): NbSearchError { return new NbSearchError('CONFIGURATION_ERROR', `${source} is invalid: ${issues.slice(0, 4).map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')}.`); }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, basePath: string, warnings: ConfigurationWarning[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!allowed.has(key)) {
      const path = basePath === '' ? key : `${basePath}.${key}`;
      warnings.push({ code: 'UNKNOWN_CONFIG_FIELD', path, target: key, message: `Ignored unknown configuration field "${path}" in tolerant mode.` });
      continue;
    }
    out[key] = value;
  }
  return out;
}

function sanitizePatchTolerant(value: unknown, warnings: ConfigurationWarning[]): unknown {
  if (!isPlainObject(value)) return value;
  const root = stripKeys(value, PATCH_ROOT_KEYS, '', warnings);
  if (isPlainObject(root['provider_instances'])) {
    const instances: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(root['provider_instances'])) {
      instances[id] = isPlainObject(entry) ? stripKeys(entry, PROVIDER_INSTANCE_KEYS, `provider_instances.${id}`, warnings) : entry;
    }
    root['provider_instances'] = instances;
  }
  if (isPlainObject(root['credential_slots'])) {
    const slots: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(root['credential_slots'])) {
      slots[id] = isPlainObject(entry) ? stripKeys(entry, CREDENTIAL_SLOT_KEYS, `credential_slots.${id}`, warnings) : entry;
    }
    root['credential_slots'] = slots;
  }
  if (isPlainObject(root['lanes'])) {
    const lanes: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(root['lanes'])) {
      lanes[id] = isPlainObject(entry) ? stripKeys(entry, LANE_KEYS, `lanes.${id}`, warnings) : entry;
    }
    root['lanes'] = lanes;
  }
  if (isPlainObject(root['defaults'])) {
    const defaults = stripKeys(root['defaults'], DEFAULTS_KEYS, 'defaults', warnings);
    if (Array.isArray(defaults['fetch_chain'])) {
      defaults['fetch_chain'] = defaults['fetch_chain'].map((entry, idx) =>
        isPlainObject(entry) ? stripKeys(entry, FETCH_CHAIN_KEYS, `defaults.fetch_chain[${String(idx)}]`, warnings) : entry,
      );
    }
    root['defaults'] = defaults;
  }
  if (isPlainObject(root['presets'])) {
    const presets: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(root['presets'])) {
      presets[id] = isPlainObject(entry) ? stripKeys(entry, PRESET_KEYS, `presets.${id}`, warnings) : entry;
    }
    root['presets'] = presets;
  }
  if (isPlainObject(root['fetch'])) {
    const fetchObj = stripKeys(root['fetch'], FETCH_KEYS, 'fetch', warnings);
    if (Array.isArray(fetchObj['file_scopes'])) {
      fetchObj['file_scopes'] = fetchObj['file_scopes'].map((entry, idx) =>
        isPlainObject(entry) ? stripKeys(entry, FILE_SCOPE_KEYS, `fetch.file_scopes[${String(idx)}]`, warnings) : entry,
      );
    }
    if (isPlainObject(fetchObj['routing'])) {
      fetchObj['routing'] = stripKeys(fetchObj['routing'], ROUTING_KEYS, 'fetch.routing', warnings);
    }
    root['fetch'] = fetchObj;
  }
  if (isPlainObject(root['execution'])) {
    const execObj = stripKeys(root['execution'], EXECUTION_KEYS, 'execution', warnings);
    if (isPlainObject(execObj['fetch'])) {
      const fetchExec = stripKeys(execObj['fetch'], FETCH_EXECUTION_KEYS, 'execution.fetch', warnings);
      if (isPlainObject(fetchExec['quality'])) {
        fetchExec['quality'] = stripKeys(fetchExec['quality'], QUALITY_KEYS, 'execution.fetch.quality', warnings);
      }
      execObj['fetch'] = fetchExec;
    }
    root['execution'] = execObj;
  }
  return root;
}

function sanitizeResolvedTolerant(value: unknown, warnings: ConfigurationWarning[]): unknown {
  if (!isPlainObject(value)) return value;
  const copy = structuredClone(value) as Record<string, unknown>;
  const instances = isPlainObject(copy['provider_instances']) ? copy['provider_instances'] : undefined;
  const slots = isPlainObject(copy['credential_slots']) ? copy['credential_slots'] : undefined;
  const lanes = isPlainObject(copy['lanes']) ? copy['lanes'] : undefined;

  if (instances !== undefined && slots !== undefined) {
    for (const [id, rawInstance] of Object.entries(instances)) {
      if (!isPlainObject(rawInstance) || typeof rawInstance['credential_slot_id'] !== 'string') continue;
      const slot = slots[rawInstance['credential_slot_id']];
      if (!isPlainObject(slot) || slot['provider_id'] !== rawInstance['provider_id']) {
        warnings.push({
          code: 'UNKNOWN_CONFIG_FIELD',
          path: `provider_instances.${id}.credential_slot_id`,
          target: rawInstance['credential_slot_id'],
          message: `Ignored invalid credential_slot_id "${rawInstance['credential_slot_id']}" on provider instance "${id}".`,
        });
        delete rawInstance['credential_slot_id'];
      }
    }
  }

  if (lanes !== undefined && instances !== undefined) {
    for (const [laneId, rawLane] of Object.entries(lanes)) {
      if (!isPlainObject(rawLane) || typeof rawLane['provider_instance_id'] !== 'string') continue;
      if (instances[rawLane['provider_instance_id']] === undefined) {
        warnings.push({
          code: 'UNKNOWN_LANE',
          path: `lanes.${laneId}`,
          target: laneId,
          message: `Skipped lane "${laneId}" referencing unknown provider instance "${rawLane['provider_instance_id']}".`,
        });
        delete lanes[laneId];
      }
    }
  }

  if (lanes !== undefined && isPlainObject(copy['defaults'])) {
    const defaults = copy['defaults'];
    const rawSearchLane = defaults['search_lane'];
    if (typeof rawSearchLane === 'string' && lanes[rawSearchLane] === undefined) {
      warnings.push({
        code: 'UNKNOWN_LANE',
        path: 'defaults.search_lane',
        target: rawSearchLane,
        message: `Default search lane "${rawSearchLane}" is not defined in lanes.`,
      });
      delete defaults['search_lane'];
    }

    if (Array.isArray(defaults['fetch_chain'])) {
      const nextChains: unknown[] = [];
      for (const [chainIndex, rawChain] of defaults['fetch_chain'].entries()) {
        if (!isPlainObject(rawChain) || !Array.isArray(rawChain['pipelines'])) { nextChains.push(rawChain); continue; }
        const kept: string[] = [];
        for (const pipeline of rawChain['pipelines']) {
          if (typeof pipeline === 'string' && lanes[pipeline] !== undefined) {
            kept.push(pipeline);
          } else if (typeof pipeline === 'string') {
            warnings.push({
              code: 'UNKNOWN_PIPELINE',
              path: `defaults.fetch_chain[${String(chainIndex)}].pipelines`,
              target: pipeline,
              message: `Skipped unknown fetch pipeline "${pipeline}" in defaults.fetch_chain.`,
            });
          }
        }
        if (kept.length > 0) {
          nextChains.push({ ...rawChain, pipelines: kept });
        } else {
          const fallbackPipelines = rawChain['input_kind'] === 'url'
            ? ['direct.fetch', 'jina.reader'].filter((id) => lanes[id] !== undefined)
            : ['direct.local'].filter((id) => lanes[id] !== undefined);
          if (fallbackPipelines.length > 0) {
            warnings.push({
              code: 'FALLBACK_SELECTED',
              path: `defaults.fetch_chain[${String(chainIndex)}].pipelines`,
              fallback: fallbackPipelines.join(','),
              message: `Fell back to [${fallbackPipelines.join(', ')}] after filtering unknown pipelines.`,
            });
            nextChains.push({ ...rawChain, pipelines: fallbackPipelines });
          }
        }
      }
      if (nextChains.length > 0) defaults['fetch_chain'] = nextChains;
      else delete defaults['fetch_chain'];
    }
  }

  if (lanes !== undefined && isPlainObject(copy['presets'])) {
    const presets = copy['presets'];
    for (const [name, rawPreset] of Object.entries(presets)) {
      if (!isPlainObject(rawPreset) || !Array.isArray(rawPreset['lanes'])) continue;
      const kept: string[] = [];
      for (const laneId of rawPreset['lanes']) {
        if (typeof laneId === 'string' && lanes[laneId] !== undefined) kept.push(laneId);
        else if (typeof laneId === 'string') {
          warnings.push({
            code: 'UNKNOWN_LANE',
            path: `presets.${name}.lanes`,
            target: laneId,
            message: `Skipped unknown lane "${laneId}" in preset "${name}".`,
          });
        }
      }
      if (kept.length === 0) delete presets[name];
      else presets[name] = { ...rawPreset, lanes: [...new Set(kept)] };
    }
  }

  if (lanes !== undefined && isPlainObject(copy['fetch']) && isPlainObject(copy['fetch']['routing'])) {
    const routing = copy['fetch']['routing'];
    if (Array.isArray(routing['disabled_builtin_rules'])) {
      const validIds = new Set(BUILTIN_FETCH_ROUTE_RULES.map((rule) => rule.id));
      routing['disabled_builtin_rules'] = routing['disabled_builtin_rules'].filter((id) => {
        if (typeof id === 'string' && validIds.has(id)) return true;
        if (typeof id === 'string') {
          warnings.push({
            code: 'UNKNOWN_CONFIG_FIELD',
            path: 'fetch.routing.disabled_builtin_rules',
            target: id,
            message: `Ignored unknown built-in fetch route rule "${id}".`,
          });
        }
        return false;
      });
    }
    if (Array.isArray(routing['rules'])) {
      const nextRules: unknown[] = [];
      for (const [ruleIndex, rawRule] of routing['rules'].entries()) {
        if (!isPlainObject(rawRule) || !isPlainObject(rawRule['action']) || !Array.isArray(rawRule['action']['pipelines'])) {
          nextRules.push(rawRule);
          continue;
        }
        const kept: string[] = [];
        for (const pipeline of rawRule['action']['pipelines']) {
          if (typeof pipeline === 'string' && lanes[pipeline] !== undefined) kept.push(pipeline);
          else if (typeof pipeline === 'string') {
            warnings.push({
              code: 'UNKNOWN_PIPELINE',
              path: `fetch.routing.rules[${String(ruleIndex)}].action.pipelines`,
              target: pipeline,
              message: `Skipped unknown fetch pipeline "${pipeline}" in routing rule.`,
            });
          }
        }
        if (kept.length > 0) {
          nextRules.push({ ...rawRule, action: { ...rawRule['action'], pipelines: kept } });
        }
      }
      routing['rules'] = nextRules;
    }
  }

  return copy;
}
