import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve, basename } from 'node:path'
// Recovery utility added during maintenance-source restoration, not the lost
// archive build script. Normal builds consume maintained sources without rewriting.
const mode = process.argv[2]
if (!['--check', '--write'].includes(mode)) throw new Error('Use --check or --write')
const input = resolve(import.meta.dirname, '../vendor/direct-dependencies/guarded-fetch')
const metadata = JSON.parse(await readFile(resolve(input, 'package.json'), 'utf8'))
if (metadata.version !== '0.1.5') throw new Error('Expected guarded-fetch 0.1.5')
const map = JSON.parse(await readFile(resolve(input, 'source-map/index.mjs.map'), 'utf8'))
if (map.sources.length !== 12) throw new Error('Expected the twelve recovered source-map modules')
const output = resolve(import.meta.dirname, '../src/vendor/guarded-fetch')
if (mode === '--write') await mkdir(output, { recursive: true })
async function emit(name, source) {
  // Repository convention: explicit `.ts` relative specifiers so Node can run src/ directly.
  source = source.replace(/(from\s+'\.\/[A-Za-z0-9-]+)(')/g, '$1.ts$2')
  const path = resolve(output, name)
  if (mode === '--write') await writeFile(path, source)
  else if (await readFile(path, 'utf8') !== source) throw new Error('Recovered source differs: ' + name)
}
function replace(text, before, after) {
  if (!text.includes(before)) throw new Error('Pinned guarded-fetch source changed: ' + before)
  return text.replace(before, after)
}
for (let index = 0; index < map.sources.length; index++) {
  const name = basename(map.sources[index])
  let source = map.sourcesContent[index]
  if (typeof source !== 'string') throw new Error('Source content missing: ' + name)
  if (name === 'hostname-safety.ts') {
    source = replace(source, '  hostname: string,\n): Promise<HostnameSafetyResult>', '  hostname: string,\n  targetUrl?: URL,\n  allowSyntheticDnsAddress?: (address: string, target: URL) => boolean,\n): Promise<HostnameSafetyResult>')
    source = replace(source, 'import { isAddressUnsafeForServerSideFetch }', 'import { isAddressUnsafeForServerSideFetch, isSyntheticDnsIpv4Address }')
    source = replace(source, "  if (host === 'localhost' || host.endsWith('.localhost')) {", "  const dnsName = host.replace(/\\.$/, '');\n  if (dnsName === 'localhost' || dnsName.endsWith('.localhost')) {")
    source = replace(source, "if (host.endsWith('.local'))", "if (dnsName.endsWith('.local'))")
    source = replace(source, `  if (
    addresses.some(({ address }) => isAddressUnsafeForServerSideFetch(address))
  ) {
    return {
      safe: false,
      subReason: HostnameUnsafeSubReason.DNS_UNSAFE_ADDRESS,
    };
  }`, `  const unsafe = addresses.filter(({ address }) => isAddressUnsafeForServerSideFetch(address));
  if (unsafe.some(({ address }) => !allowSyntheticDnsAddress?.(address, targetUrl!))) {
    // Only public hostnames blocked exclusively by the benchmark range may fall back.
    const publicName = dnsName.includes('.') && !/(?:^|\\.)(?:local|localhost|internal|lan|home|home\\.arpa|localdomain|test|example|invalid|onion|alt)$/.test(dnsName);
    return {
      safe: false,
      subReason: publicName && unsafe.every(({ address }) => isSyntheticDnsIpv4Address(address))
        ? HostnameUnsafeSubReason.SYNTHETIC_DNS_WITHOUT_PROXY
        : HostnameUnsafeSubReason.DNS_UNSAFE_ADDRESS,
    };
  }`)
  }
  if (name === 'ip-address.ts') {
    source = replace(source, '/**\n * IPv4 ranges', `/** RFC 2544 benchmark IPv4 addresses can be synthetic DNS tokens behind a proxy. */
export function isSyntheticDnsIpv4Address(address: string): boolean {
  return net.isIP(address) === 4 && /^198\\.(?:18|19)\\./.test(address);
}

/**
 * IPv4 ranges`)
    source = replace(source, 'a === 198 && b >= 18 && b <= 19', 'isSyntheticDnsIpv4Address(v4)')
  }
  if (name === 'url-blocked.ts') {
    source = replace(source, "  DNS_UNSAFE_ADDRESS: 'dns_unsafe_address',", "  DNS_UNSAFE_ADDRESS: 'dns_unsafe_address',\n  SYNTHETIC_DNS_WITHOUT_PROXY: 'synthetic_dns_without_proxy',")
  }
  if (name === 'errors.ts') {
    source = replace(source, '/**\n * Error codes', "import type { UrlBlockedSubReason } from './url-blocked';\n\n/**\n * Error codes")
    source = replace(source, '  readonly status?: number;', '  readonly status?: number;\n  readonly subReason?: UrlBlockedSubReason;')
    source = replace(source, '      status?: number;', '      status?: number;\n      subReason?: UrlBlockedSubReason;')
    source = replace(source, '    this.status = details.status;', '    this.status = details.status;\n    this.subReason = details.subReason;')
  }
  if (name === 'assert-url-safe.ts') {
    source = replace(source, '  skipSsrfCheckForAllowedHosts?: boolean;', '  skipSsrfCheckForAllowedHosts?: boolean;\n\n  /** NB Search: permit synthetic hostname DNS tokens only on the selected proxy route. */\n  allowSyntheticDnsAddress?: (address: string, target: URL) => boolean;')
    source = replace(source, '    skipSsrfCheckForAllowedHosts = false,', '    skipSsrfCheckForAllowedHosts = false,\n    allowSyntheticDnsAddress,')
    source = replace(source, 'checkHostnameSafetyForServerSideFetch(lookupHost)', 'checkHostnameSafetyForServerSideFetch(lookupHost, url, allowSyntheticDnsAddress)')
    source = replace(source, '      details,\n    );', '      { ...details, subReason },\n    );')
  }
  if (name === 'guarded-fetch.ts') {
    source = replace(source, '    skipSsrfCheckForAllowedHosts,', '    skipSsrfCheckForAllowedHosts,\n    allowSyntheticDnsAddress,')
    source = replace(source, '    skipSsrfCheckForAllowedHosts,\n    opaqueErrors,', '    skipSsrfCheckForAllowedHosts,\n    allowSyntheticDnsAddress,\n    opaqueErrors,')
  }
  if (name === 'guarded-fetch.ts') source = replace(source, '(fetchInit as Record<string, unknown>).dispatcher', "(fetchInit as Record<string, unknown>)['dispatcher']")
  await emit(name, '// Recovered from guarded-fetch 0.1.5 source map (Apache-2.0); NB Search synthetic-DNS addition where noted.\n' + source)
}
await emit('index.ts', '// Recovered from guarded-fetch 0.1.5 upstream commit bacdd4336d2b4b2474da02fb0e0c6212578964be (Apache-2.0).\n' + await readFile(resolve(input, 'src/index.ts'), 'utf8'))
console.log('guarded-fetch 0.1.5: twelve source-map modules and upstream export barrel ' + (mode === '--write' ? 'restored' : 'verified'))
