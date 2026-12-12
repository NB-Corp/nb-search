import type { ProviderAuthMode } from './config-schema.ts';
import {
  BRAVE_ORIGIN,
  FIRECRAWL_ORIGIN,
  JINA_READER_ORIGIN,
  KEENABLE_ORIGIN,
  PARALLEL_ORIGIN,
  TINYFISH_FETCH_ORIGIN,
  TINYFISH_SEARCH_ORIGIN,
} from './provider-origins.ts';
import { getCustomHttpOptionsJsonSchema } from './custom-http-schema.ts';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return value;
}

export type ProviderMetadataCategory =
  | 'search'
  | 'fetch'
  | 'hybrid'
  | 'synthesis'
  | 'research'
  | 'local'
  | 'custom';

export type ProviderNativeAuth =
  | 'none'
  | 'bearer'
  | 'x-api-key'
  | 'x-subscription-token'
  | 'bot'
  | 'custom';

export interface ProviderMetadataEntry {
  provider_id: string;
  display_name: string;
  category: ProviderMetadataCategory;
  supports_split_base_urls: boolean;
  default_search_base_url?: string;
  default_fetch_base_url?: string;
  native_auth: ProviderNativeAuth;
  supported_auth_modes: readonly ProviderAuthMode[];
  default_env_key?: string;
  docs_url?: string;
  option_json_schema?: Readonly<Record<string, unknown>>;
}

const RAW_PROVIDER_METADATA_CATALOG: ProviderMetadataEntry[] = [
  // Original 19 built-in providers
  {
    provider_id: 'direct-http',
    display_name: 'Direct HTTP',
    category: 'fetch',
    supports_split_base_urls: false,
    native_auth: 'none',
    supported_auth_modes: [],
  },
  {
    provider_id: 'wayback',
    display_name: 'Wayback Machine',
    category: 'fetch',
    supports_split_base_urls: false,
    default_fetch_base_url: 'https://archive.org',
    native_auth: 'none',
    supported_auth_modes: [],
    docs_url: 'https://archive.org/help/wayback_api.php',
  },
  {
    provider_id: 'browser-render',
    display_name: 'Browser Render (Playwright)',
    category: 'fetch',
    supports_split_base_urls: false,
    native_auth: 'none',
    supported_auth_modes: [],
    docs_url: 'https://playwright.dev/docs/intro',
  },
  {
    provider_id: 'jina-reader',
    display_name: 'Jina Reader',
    category: 'fetch',
    supports_split_base_urls: false,
    default_fetch_base_url: JINA_READER_ORIGIN,
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_JINA_API_KEY',
    docs_url: 'https://jina.ai/reader/',
  },
  {
    provider_id: 'exa',
    display_name: 'Exa',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.exa.ai',
    default_fetch_base_url: 'https://api.exa.ai',
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_EXA_API_KEY',
    docs_url: 'https://docs.exa.ai/reference/getting-started',
  },
  {
    provider_id: 'tavily',
    display_name: 'Tavily',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.tavily.com',
    default_fetch_base_url: 'https://api.tavily.com',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_TAVILY_API_KEY',
    docs_url: 'https://docs.tavily.com/documentation/api-reference/introduction',
  },
  {
    provider_id: 'firecrawl',
    display_name: 'Firecrawl',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: FIRECRAWL_ORIGIN,
    default_fetch_base_url: FIRECRAWL_ORIGIN,
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_FIRECRAWL_API_KEY',
    docs_url: 'https://docs.firecrawl.dev/api-reference/introduction',
  },
  {
    provider_id: 'brave',
    display_name: 'Brave Search',
    category: 'search',
    supports_split_base_urls: true,
    default_search_base_url: BRAVE_ORIGIN,
    native_auth: 'x-subscription-token',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_BRAVE_API_KEY',
    docs_url: 'https://api-dashboard.search.brave.com/documentation',
  },
  {
    provider_id: 'context7',
    display_name: 'Context7',
    category: 'search',
    supports_split_base_urls: false,
    default_search_base_url: 'https://context7.com',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_CONTEXT7_API_KEY',
    docs_url: 'https://context7.com/docs',
  },
  {
    provider_id: 'zhipu',
    display_name: 'Zhipu Web Search',
    category: 'search',
    supports_split_base_urls: false,
    default_search_base_url: 'https://open.bigmodel.cn/api',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_ZHIPU_API_KEY',
    docs_url: 'https://open.bigmodel.cn/dev/api',
  },
  {
    provider_id: 'zhihu',
    display_name: 'Zhihu',
    category: 'hybrid',
    supports_split_base_urls: false,
    default_search_base_url: 'https://developer.zhihu.com',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_ZHIHU_API_KEY',
    docs_url: 'https://developer.zhihu.com/',
  },
  {
    provider_id: 'github',
    display_name: 'GitHub',
    category: 'search',
    supports_split_base_urls: false,
    default_search_base_url: 'https://api.github.com',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_GITHUB_TOKEN',
    docs_url: 'https://docs.github.com/en/rest/search/search',
  },
  {
    provider_id: 'duckduckgo',
    display_name: 'DuckDuckGo',
    category: 'search',
    supports_split_base_urls: false,
    native_auth: 'none',
    supported_auth_modes: [],
  },
  {
    provider_id: 'parallel',
    display_name: 'Parallel',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: PARALLEL_ORIGIN,
    default_fetch_base_url: PARALLEL_ORIGIN,
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_PARALLEL_API_KEY',
    docs_url: 'https://docs.parallel.ai/api-reference/search/web',
  },
  {
    provider_id: 'searxng',
    display_name: 'SearXNG',
    category: 'search',
    supports_split_base_urls: false,
    native_auth: 'none',
    supported_auth_modes: [],
    docs_url: 'https://docs.searxng.org/dev/search_api.html',
  },
  {
    provider_id: 'openai-compatible',
    display_name: 'OpenAI-Compatible',
    category: 'synthesis',
    supports_split_base_urls: true,
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_OAC_API_KEY',
  },
  {
    provider_id: 'grok',
    display_name: 'Grok (xAI)',
    category: 'synthesis',
    supports_split_base_urls: false,
    default_search_base_url: 'https://api.x.ai',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_GROK_API_KEY',
    docs_url: 'https://docs.x.ai/docs/api-reference',
  },
  {
    provider_id: 'grok-multi-agent',
    display_name: 'Grok Multi-Agent',
    category: 'research',
    supports_split_base_urls: false,
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_GROK_API_KEY',
    docs_url: 'https://docs.x.ai/docs/api-reference',
  },
  {
    provider_id: 'grok-research',
    display_name: 'Grok Research',
    category: 'research',
    supports_split_base_urls: false,
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer'],
    default_env_key: 'NB_SEARCH_GROK_RESEARCH_API_KEY',
  },
  {
    provider_id: 'script',
    display_name: 'Local Script',
    category: 'local',
    supports_split_base_urls: false,
    native_auth: 'none',
    supported_auth_modes: [],
  },

  // Batch 1 providers (2)
  {
    provider_id: 'keenable',
    display_name: 'Keenable',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: KEENABLE_ORIGIN,
    default_fetch_base_url: KEENABLE_ORIGIN,
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_KEENABLE_API_KEY',
    docs_url: 'https://keenable.ai/',
  },
  {
    provider_id: 'tinyfish',
    display_name: 'TinyFish',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: TINYFISH_SEARCH_ORIGIN,
    default_fetch_base_url: TINYFISH_FETCH_ORIGIN,
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_TINYFISH_API_KEY',
    docs_url: 'https://docs.tinyfish.ai/',
  },

  // Batch 2A ecosystem providers (12)
  {
    provider_id: 'perplexity',
    display_name: 'Perplexity',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.perplexity.ai',
    default_fetch_base_url: 'https://api.perplexity.ai',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_PERPLEXITY_API_KEY',
    docs_url: 'https://docs.perplexity.ai/api-reference/search-post',
  },
  {
    provider_id: 'octen',
    display_name: 'Octen',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.octen.ai',
    default_fetch_base_url: 'https://api.octen.ai',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_OCTEN_API_KEY',
    docs_url: 'https://docs.octen.ai/api-reference/search',
  },
  {
    provider_id: 'serper',
    display_name: 'Serper',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://google.serper.dev',
    default_fetch_base_url: 'https://scrape.serper.dev',
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_SERPER_API_KEY',
    docs_url: 'https://serper.dev/',
  },
  {
    provider_id: 'nimble',
    display_name: 'Nimble',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://sdk.nimbleway.com',
    default_fetch_base_url: 'https://sdk.nimbleway.com',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_NIMBLE_API_KEY',
    docs_url: 'https://docs.nimbleway.com/api-reference/introduction',
  },
  {
    provider_id: 'you',
    display_name: 'You.com',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://ydc-index.io',
    default_fetch_base_url: 'https://ydc-index.io',
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_YOU_API_KEY',
    docs_url: 'https://you.com/docs/api-reference/search/v1-search',
  },
  {
    provider_id: 'linkup',
    display_name: 'Linkup',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.linkup.so',
    default_fetch_base_url: 'https://api.linkup.so',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_LINKUP_API_KEY',
    docs_url: 'https://docs.linkup.so/pages/documentation/endpoints/search/reference',
  },
  {
    provider_id: 'deepseek',
    display_name: 'DeepSeek Search',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.deepseek.com',
    default_fetch_base_url: 'https://api.deepseek.com',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_DEEPSEEK_API_KEY',
    docs_url: 'https://api-docs.deepseek.com/guides/search',
  },
  {
    provider_id: 'valyu',
    display_name: 'Valyu',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.valyu.ai',
    default_fetch_base_url: 'https://api.valyu.ai',
    native_auth: 'x-api-key',
    supported_auth_modes: ['auto', 'x-api-key', 'bearer'],
    default_env_key: 'NB_SEARCH_VALYU_API_KEY',
    docs_url: 'https://docs.valyu.ai/api-reference/endpoint/search',
  },
  {
    provider_id: 'kagi',
    display_name: 'Kagi',
    category: 'hybrid',
    supports_split_base_urls: true,
    default_search_base_url: 'https://kagi.com/api/v1',
    default_fetch_base_url: 'https://kagi.com/api/v1',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_KAGI_API_KEY',
    docs_url: 'https://help.kagi.com/kagi/api/search.html',
  },
  {
    provider_id: 'bocha',
    display_name: 'Bocha',
    category: 'search',
    supports_split_base_urls: true,
    default_search_base_url: 'https://api.bocha.cn',
    native_auth: 'bearer',
    supported_auth_modes: ['auto', 'bearer', 'x-api-key'],
    default_env_key: 'NB_SEARCH_BOCHA_API_KEY',
    docs_url: 'https://open.bochaai.com/',
  },
  {
    provider_id: 'hackernews',
    display_name: 'Hacker News (Algolia)',
    category: 'search',
    supports_split_base_urls: false,
    default_search_base_url: 'https://hn.algolia.com',
    native_auth: 'none',
    supported_auth_modes: [],
    docs_url: 'https://hn.algolia.com/api',
  },
  {
    provider_id: 'wikipedia',
    display_name: 'Wikipedia',
    category: 'search',
    supports_split_base_urls: false,
    default_search_base_url: 'https://en.wikipedia.org',
    native_auth: 'none',
    supported_auth_modes: [],
    docs_url: 'https://www.mediawiki.org/wiki/API:Search',
  },

  // Declarative zero-code custom HTTP provider (1)
  {
    provider_id: 'custom-http',
    display_name: 'Custom HTTP',
    category: 'custom',
    supports_split_base_urls: true,
    native_auth: 'custom',
    supported_auth_modes: [],
    option_json_schema: getCustomHttpOptionsJsonSchema(),
  },
];

export const PROVIDER_METADATA_CATALOG: readonly ProviderMetadataEntry[] = deepFreeze(RAW_PROVIDER_METADATA_CATALOG);

export function listProviderMetadata(): ProviderMetadataEntry[] {
  return structuredClone(PROVIDER_METADATA_CATALOG) as ProviderMetadataEntry[];
}

export function getProviderMetadata(providerId: string): ProviderMetadataEntry | undefined {
  const found = PROVIDER_METADATA_CATALOG.find((entry) => entry.provider_id === providerId);
  return found === undefined ? undefined : structuredClone(found);
}
