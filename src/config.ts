import { resolve } from 'node:path';
import type { BrowserRenderIo } from './browser-render.ts';
import type { CanonicalConfig, CanonicalConfigPatch, ConfigCompatMode, ConfigurationWarning, FetchChainConfig, LaneConfig, ProviderInstanceConfig } from './config-schema.ts';
import { resolveCompatMode, resolveConfiguration, type ResolvedConfiguration } from './config-sources.ts';
import type { DirectFetchIo } from './fetch-security.ts';
import { directFetchIoForEnvironment } from './direct-proxy.ts';
import { NbSearchError } from './errors.ts';
import { KeyScheduler } from './key-scheduler.ts';
import { createGuardedHttpTransport, customHttpReadiness, shouldUseGuardedTransport } from './providers/custom-http.ts';
import { createZhihuQuotaLedger } from './providers/zhihu-quota.ts';
import { builtInProviderRegistrations, builtInProviderRegistrationsForInternalTest, ProviderRegistry, type ProviderPorts, type ProviderRegistration } from './provider-registry.ts';
import { FetchJsonTransport, type JsonTransport } from './transport.ts';
import type { FetchOperationDescriptor, FetchProvider, QueryExecution, QueryOperationDescriptor, QueryProvider } from './types.ts';

export interface LaneBinding {
  id: string; config: LaneConfig; instance: ProviderInstanceConfig; provider_id: string; built_in: boolean;
  query_operation?: QueryOperationDescriptor; fetch_operation?: FetchOperationDescriptor; query_provider?: QueryProvider; fetch_provider?: FetchProvider;
  availability: 'ready' | 'unavailable'; issues: string[]; execution_modes: QueryExecution[];
}
export interface AppConfiguration {
  home: string;
  jobs_root: string;
  retention_hours: number;
  log_level: 'error' | 'warn' | 'info' | 'debug';
  resolved: ResolvedConfiguration;
  registry: ProviderRegistry;
  ports_by_instance: ReadonlyMap<string, ProviderPorts>;
  key_schedulers: ReadonlyMap<string, KeyScheduler>;
  lanes: Readonly<Record<string, LaneBinding>>;
  warnings: readonly ConfigurationWarning[];
}
export interface LoadConfigurationOptions {
  config?: CanonicalConfigPatch;
  overrides?: CanonicalConfigPatch;
  provider_registrations?: readonly ProviderRegistration[];
  test_only_direct_fetch_io?: DirectFetchIo;
  test_only_browser_render_io?: BrowserRenderIo;
  cwd?: string;
  homeDirectory?: string;
  now?: () => Date;
  compat?: ConfigCompatMode;
}
export function hasConfiguredEndpoint(instance: Pick<ProviderInstanceConfig, 'base_url' | 'search_base_url' | 'fetch_base_url'>): boolean {
  return instance.base_url !== undefined || instance.search_base_url !== undefined || instance.fetch_base_url !== undefined;
}
export function loadConfiguration(env: NodeJS.ProcessEnv = process.env, transport: JsonTransport = new FetchJsonTransport(), options: LoadConfigurationOptions = {}): AppConfiguration {
  const compat = resolveCompatMode(options.compat, env);
  const resolved = resolveConfiguration({ env, compat, ...(options.config === undefined ? {} : { config: options.config }), ...(options.overrides === undefined ? {} : { overrides: options.overrides }), ...(options.cwd === undefined ? {} : { cwd: options.cwd }), ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }) });
  return configurationFromResolved(resolved, transport, { ...options, compat }, env);
}
export function configurationFromResolved(resolved: ResolvedConfiguration, transport: JsonTransport = new FetchJsonTransport(), options: LoadConfigurationOptions = {}, env: NodeJS.ProcessEnv = process.env): AppConfiguration {
  const compat = options.compat ?? resolved.compat ?? resolveCompatMode(undefined, env);
  const directIo = options.test_only_direct_fetch_io ?? directFetchIoForEnvironment(env);
  const builtIns = options.test_only_browser_render_io === undefined ? builtInProviderRegistrations(directIo, transport) : builtInProviderRegistrationsForInternalTest(directIo, options.test_only_browser_render_io, transport);
  const registry = new ProviderRegistry(builtIns, options.provider_registrations ?? []); const ports = new Map<string, ProviderPorts>(); const keySchedulers = new Map<string, KeyScheduler>(); const zhihuLedger = createZhihuQuotaLedger();
  const warnings: ConfigurationWarning[] = [...resolved.warnings];
  for (const [instanceId, instance] of Object.entries(resolved.config.provider_instances)) {
    const descriptor = registry.descriptor(instance.provider_id);
    if (descriptor === undefined) {
      if (compat === 'tolerant') {
        warnings.push({ code: 'UNKNOWN_PROVIDER', path: `provider_instances.${instanceId}`, target: instance.provider_id, message: `Provider "${instance.provider_id}" on instance "${instanceId}" is not registered.` });
      }
      continue;
    }
    if (!instance.enabled) continue;
    assertEndpointActivation(instanceId, instance, descriptor.activation.endpoint);
    registry.validateAuthModes(instanceId, instance);
    const credential = instance.credential_slot_id === undefined ? undefined : resolved.secret_bindings.get(instance.credential_slot_id);
    const configured = (descriptor.activation.credential === 'none' || credential !== undefined) && (descriptor.activation.endpoint !== 'required' || hasConfiguredEndpoint(instance));
    if (!configured) continue;
    const clock = options.now ?? (() => new Date());
    const instanceTransport =
      instance.provider_id === 'custom-http' && shouldUseGuardedTransport(instance) && transport instanceof FetchJsonTransport
        ? createGuardedHttpTransport({ env })
        : transport;
    const needsScheduler = credential !== undefined && registry.isBuiltIn(instance.provider_id)
      && (instance.provider_id !== 'custom-http' || customHttpReadiness(instance, true).credential_requirement === 'required');
    const scheduler = needsScheduler ? new KeyScheduler(instanceId, instance, credential, instanceTransport, clock, zhihuLedger) : undefined;
    if (scheduler !== undefined) keySchedulers.set(instanceId, scheduler);
    const created = registry.create(instanceId, instance, { ...(credential === undefined ? {} : { credential }), transports: { http: scheduler ?? instanceTransport }, clock }); ports.set(instanceId, created);
  }
  const lanes: Record<string, LaneBinding> = {};
  for (const [id, lane] of Object.entries(resolved.config.lanes)) {
    const instance = resolved.config.provider_instances[lane.provider_instance_id]!; const descriptor = registry.descriptor(instance.provider_id); const queryOperation = descriptor?.query_operations.find((item) => item.operation_id === lane.operation_id); const fetchOperation = descriptor?.fetch_operations.find((item) => item.operation_id === lane.operation_id); const instancePorts = ports.get(lane.provider_instance_id); const queryProvider = instancePorts?.query[lane.operation_id]; const fetchProvider = instancePorts?.fetch[lane.operation_id]; const issues: string[] = [];
    if (descriptor === undefined) issues.push('LANE_NOT_REGISTERED'); else if (queryOperation === undefined && fetchOperation === undefined) issues.push('OPERATION_NOT_REGISTERED');
    if (!instance.enabled) issues.push('LANE_NOT_CONFIGURED');
    else if (instance.provider_id === 'browser-render' && fetchOperation !== undefined && fetchProvider === undefined) issues.push('BROWSER_NOT_INSTALLED');
    else if (instance.provider_id === 'custom-http' && ((queryOperation !== undefined && queryProvider === undefined) || (fetchOperation !== undefined && fetchProvider === undefined))) {
      const hasCredential = instance.credential_slot_id !== undefined && resolved.secret_bindings.get(instance.credential_slot_id) !== undefined;
      const opReadiness = customHttpReadiness(instance, hasCredential).operations[lane.operation_id === 'fetch' ? 'fetch' : 'search'];
      issues.push(...(opReadiness.issues.length > 0 ? opReadiness.issues : ['LANE_NOT_CONFIGURED']));
    }
    else if ((queryOperation !== undefined && queryProvider === undefined) || (fetchOperation !== undefined && fetchProvider === undefined)) issues.push(descriptor?.activation.endpoint === 'required' && !hasConfiguredEndpoint(instance) ? 'ENDPOINT_NOT_CONFIGURED' : 'LANE_NOT_CONFIGURED');
    const ready = issues.length === 0;
    if (id === 'github.repositories' && (instance.credential_slot_id === undefined || resolved.secret_bindings.get(instance.credential_slot_id) === undefined) && ready) issues.push('RATE_LIMIT_UNAUTHENTICATED');
    const builtIn = descriptor !== undefined && registry.isBuiltIn(instance.provider_id); const executionModes = laneExecutionModes(builtIn, ready, queryOperation, fetchOperation);
    lanes[id] = { id, config: lane, instance, provider_id: instance.provider_id, built_in: builtIn, ...(queryOperation === undefined ? {} : { query_operation: queryOperation }), ...(fetchOperation === undefined ? {} : { fetch_operation: fetchOperation }), ...(queryProvider === undefined ? {} : { query_provider: queryProvider }), ...(fetchProvider === undefined ? {} : { fetch_provider: fetchProvider }), availability: ready ? 'ready' : 'unavailable', issues, execution_modes: executionModes };
  }
  let effectiveResolved = resolved;
  if (compat === 'tolerant') {
    const effectiveConfig = reconcileTolerantConfig(resolved.config, lanes, warnings);
    effectiveResolved = { ...resolved, config: effectiveConfig, warnings };
  } else {
    validateLaneConfig(resolved.config.defaults, resolved.config.presets, lanes);
    if (warnings.length !== resolved.warnings.length) effectiveResolved = { ...resolved, warnings };
  }
  return { home: resolve(effectiveResolved.config.home ?? '.'), jobs_root: resolve(effectiveResolved.config.jobs_root ?? resolve(effectiveResolved.config.home ?? '.', 'jobs')), retention_hours: effectiveResolved.config.retention_hours, log_level: effectiveResolved.config.log_level, resolved: effectiveResolved, registry, ports_by_instance: ports, key_schedulers: keySchedulers, lanes, warnings };
}
/** Shared lane execution-mode derivation: config loading and worker snapshot rebuilding must agree. */
export function laneExecutionModes(builtIn: boolean, ready: boolean, queryOperation: QueryOperationDescriptor | undefined, fetchOperation: FetchOperationDescriptor | undefined): QueryExecution[] {
  if (queryOperation !== undefined) {
    if (!ready) return [];
    if (queryOperation.async_only === true) return builtIn ? ['async'] : [];
    return builtIn && queryOperation.built_in_async ? ['sync', 'async'] : ['sync'];
  }
  if (fetchOperation !== undefined && ready) {
    return builtIn ? [...fetchOperation.execution_modes] : fetchOperation.execution_modes.includes('sync') ? ['sync'] : [];
  }
  return [];
}
export function validateConfigurationSemantics(config: CanonicalConfig, options: { compat?: ConfigCompatMode } = {}): void {
  const compat = options.compat ?? 'strict';
  const registrations = builtInProviderRegistrations(); const registry = new ProviderRegistry(registrations);
  for (const [id, instance] of Object.entries(config.provider_instances)) {
    if (!instance.enabled) continue;
    const reg = registrations.find((item) => item.descriptor.provider_id === instance.provider_id);
    if (reg !== undefined) {
      assertEndpointActivation(id, instance, reg.descriptor.activation.endpoint);
      registry.validateAuthModes(id, instance);
      reg.validate?.(id, instance);
    }
  }
  if (compat === 'tolerant') return;
  const lanes = Object.fromEntries(Object.entries(config.lanes).map(([id, lane]) => {
    const provider = config.provider_instances[lane.provider_instance_id]?.provider_id;
    return [id, { query_operation: provider === undefined ? undefined : registry.operation(provider, lane.operation_id), fetch_operation: provider === undefined ? undefined : registry.fetchOperation(provider, lane.operation_id) }];
  }));
  validateLaneConfig(config.defaults, config.presets, lanes);
}
function assertEndpointActivation(instanceId: string, instance: ProviderInstanceConfig, endpointRequirement: 'required' | 'optional' | 'none'): void {
  if (endpointRequirement === 'none' && hasConfiguredEndpoint(instance)) {
    throw new NbSearchError('CONFIGURATION_ERROR', `Provider instance ${instanceId} (${instance.provider_id}) does not accept custom base URLs.`);
  }
}
function validateLaneConfig(defaults: { search_lane?: string; fetch_chain?: readonly FetchChainConfig[] }, presets: Readonly<Record<string, { lanes: readonly string[] }>>, lanes: Readonly<Record<string, Pick<LaneBinding, 'query_operation' | 'fetch_operation'>>>): void {
  for (const [id, lane] of Object.entries(lanes)) if (lane.query_operation === undefined && lane.fetch_operation === undefined) throw new NbSearchError('LANE_NOT_REGISTERED', `Lane ${id} does not reference a registered operation.`);
  if (defaults.search_lane !== undefined && lanes[defaults.search_lane]?.query_operation === undefined) throw new NbSearchError('CONFIGURATION_ERROR', 'defaults.search_lane must reference a query operation.');
  for (const chain of defaults.fetch_chain ?? []) for (const pipelineId of chain.pipelines) if (lanes[pipelineId]?.fetch_operation === undefined) throw new NbSearchError('CONFIGURATION_ERROR', 'defaults.fetch_chain must reference fetch operations only.');
  for (const [name, preset] of Object.entries(presets)) for (const laneId of preset.lanes) { const binding = lanes[laneId]; if (binding?.query_operation?.output.channel !== 'results') throw new NbSearchError('CONFIGURATION_ERROR', `Preset ${name} must contain registered results lanes only.`); }
}
function reconcileTolerantConfig(
  config: CanonicalConfig,
  lanes: Readonly<Record<string, LaneBinding>>,
  warnings: ConfigurationWarning[],
): CanonicalConfig {
  const next = structuredClone(config);
  for (const [id, lane] of Object.entries(lanes)) {
    if (lane.query_operation === undefined && lane.fetch_operation === undefined) {
      warnings.push({ code: 'UNKNOWN_LANE', path: `lanes.${id}`, target: id, message: `Lane "${id}" does not reference a registered operation.` });
    }
  }

  const unknownDefaultWarning = warnings.find((w) => w.code === 'UNKNOWN_LANE' && w.path === 'defaults.search_lane');
  const configuredSearchLane = next.defaults.search_lane;
  const originalDefaultTarget = unknownDefaultWarning?.target ?? configuredSearchLane;
  const currentSearch = configuredSearchLane === undefined ? undefined : lanes[configuredSearchLane];
  const needsSearchFallback =
    unknownDefaultWarning !== undefined
    || (configuredSearchLane !== undefined && (currentSearch?.query_operation === undefined || currentSearch.availability !== 'ready'));
  if (needsSearchFallback) {
    if (unknownDefaultWarning === undefined && configuredSearchLane !== undefined && currentSearch?.query_operation === undefined) {
      warnings.push({ code: 'UNKNOWN_LANE', path: 'defaults.search_lane', target: configuredSearchLane, message: `Default search lane "${configuredSearchLane}" is not a registered query operation.` });
    }
    const isReadyResults = (laneId: string): boolean => {
      const binding = lanes[laneId];
      return binding !== undefined && binding.query_operation?.output.channel === 'results' && binding.availability === 'ready';
    };
    const fallbackCandidates = [
      ...(next.defaults.search_lane_fallbacks ?? []),
      'duckduckgo.search',
      'keenable.search',
      ...Object.keys(lanes).sort(),
    ];
    for (const candidate of next.defaults.search_lane_fallbacks ?? []) {
      if (lanes[candidate]?.query_operation === undefined) {
        warnings.push({ code: 'UNKNOWN_LANE', path: 'defaults.search_lane_fallbacks', target: candidate, message: `Fallback search lane "${candidate}" is not registered.` });
      }
    }
    const selected = fallbackCandidates.find(isReadyResults);
    if (selected !== undefined && selected !== configuredSearchLane) {
      next.defaults = { ...next.defaults, search_lane: selected };
      warnings.push({
        code: 'FALLBACK_SELECTED',
        path: 'defaults.search_lane',
        ...(originalDefaultTarget === undefined ? {} : { target: originalDefaultTarget }),
        fallback: selected,
        message: `Fell back from "${originalDefaultTarget ?? '<unset>'}" to ready results lane "${selected}".`,
      });
    }
  }

  if (next.defaults.fetch_chain !== undefined) {
    const nextChains: FetchChainConfig[] = [];
    for (const [index, chain] of next.defaults.fetch_chain.entries()) {
      const kept: string[] = [];
      for (const pipelineId of chain.pipelines) {
        if (lanes[pipelineId]?.fetch_operation !== undefined) kept.push(pipelineId);
        else warnings.push({ code: 'UNKNOWN_PIPELINE', path: `defaults.fetch_chain[${String(index)}].pipelines`, target: pipelineId, message: `Skipped unregistered fetch pipeline "${pipelineId}".` });
      }
      if (kept.length > 0) {
        nextChains.push({ ...chain, pipelines: kept });
      } else {
        const defaults = chain.input_kind === 'url'
          ? ['direct.fetch', 'jina.reader'].filter((id) => lanes[id]?.fetch_operation !== undefined)
          : ['direct.local'].filter((id) => lanes[id]?.fetch_operation !== undefined);
        if (defaults.length > 0) {
          warnings.push({ code: 'FALLBACK_SELECTED', path: `defaults.fetch_chain[${String(index)}].pipelines`, fallback: defaults.join(','), message: `Fell back to [${defaults.join(', ')}] after filtering unregistered pipelines.` });
          nextChains.push({ ...chain, pipelines: defaults });
        }
      }
    }
    next.defaults = { ...next.defaults, ...(nextChains.length > 0 ? { fetch_chain: nextChains } : { fetch_chain: undefined }) };
  }

  const nextPresets: Record<string, { lanes: readonly string[] }> = {};
  for (const [name, preset] of Object.entries(next.presets)) {
    const kept: string[] = [];
    for (const laneId of preset.lanes) {
      if (lanes[laneId]?.query_operation?.output.channel === 'results') kept.push(laneId);
      else warnings.push({ code: 'UNKNOWN_LANE', path: `presets.${name}.lanes`, target: laneId, message: `Skipped unregistered or non-results lane "${laneId}" in preset "${name}".` });
    }
    if (kept.length > 0) nextPresets[name] = { lanes: kept };
  }
  next.presets = nextPresets;

  const routing = next.fetch.routing;
  if (routing?.rules !== undefined) {
    const nextRules: NonNullable<typeof routing.rules> = [];
    for (const [index, rule] of routing.rules.entries()) {
      if (!('pipelines' in rule.action)) { nextRules.push(rule); continue; }
      const kept: string[] = [];
      for (const pipelineId of rule.action.pipelines) {
        if (lanes[pipelineId]?.fetch_operation !== undefined) kept.push(pipelineId);
        else warnings.push({ code: 'UNKNOWN_PIPELINE', path: `fetch.routing.rules[${String(index)}].action.pipelines`, target: pipelineId, message: `Skipped unregistered pipeline "${pipelineId}" in fetch route rule "${rule.id}".` });
      }
      if (kept.length > 0) nextRules.push({ ...rule, action: { pipelines: kept } });
    }
    next.fetch = { ...next.fetch, routing: { ...routing, rules: nextRules } };
  }

  return next;
}
