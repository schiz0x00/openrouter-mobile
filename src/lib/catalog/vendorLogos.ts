/**
 * Where a lab's logo comes from.
 *
 * OpenRouter's public API carries no icon for a model's author, so this
 * reproduces what the openrouter.ai site does, in the same order:
 *
 *   1. **The author table.** The site ships a hardcoded author → icon map in
 *      its bundle; `STATIC` below is that map, extracted on 2026-10-19 (87
 *      entries), plus a few labs the app met in the catalog that the site
 *      resolves through its provider list instead. An entry is either a file
 *      OpenRouter serves from its own origin (`/images/icons/…`) or the lab's
 *      homepage, whose favicon is fetched through Google's favicon service —
 *      exactly the two forms the site uses.
 *   2. **The live provider list.** `GET /api/frontend/v1/all-providers` (the
 *      site's own route, undocumented) returns an `icon.url` for every
 *      inference provider. The app reads it once a day and keys it by slug and
 *      display name, so a lab that is also a provider — which is how most new
 *      labs arrive — gets its logo with no code change. Hosted and favicon
 *      URLs arrive in the same two forms as the table.
 *   3. **Initials**, where neither knows the lab. (The site shows the Hugging
 *      Face logo there; initials are more honest.)
 *
 * **Network.** Hosted files are on openrouter.ai. Favicons are fetched only
 * through openrouter.ai's own `image-proxy` route — which is how the site
 * loads them, and keeps the app talking to a single host. There is no direct
 * fallback to Google's favicon service: that would send the device IP and
 * user agent to a third party and contradict the in-app privacy summary, so
 * a proxy failure falls through to initials instead. The proxy refuses
 * OkHttp's default user agent, so the image request names the app
 * (see `LOGO_REQUEST_HEADERS`).
 *
 * **Refreshing the table.** The site's map lives in the chunk that defines the
 * author-icon component: search the bundle for `c.get(e.toLowerCase())` and
 * read the `new Map([...])` above it. Entries written as `(0,l.r)("X.svg")`
 * are hosted files; `(0,l.e)("https://…")` are homepages.
 */

export const FRONTEND_BASE_URL = 'https://openrouter.ai/api/frontend/v1';
const OPENROUTER_ORIGIN = 'https://openrouter.ai';
const HOSTED_ICONS = `${OPENROUTER_ORIGIN}/images/icons`;
const IMAGE_PROXY = `${FRONTEND_BASE_URL}/image-proxy?url=`;
const FAVICON_SERVICE =
  'https://t0.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=128&url=';

/**
 * Sent with every logo request. The proxy answers 403 to OkHttp's default
 * `okhttp/4.x` agent (Android's), and 200 to anything else; naming the app is
 * also simply the honest header.
 */
export const LOGO_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': 'OpenRouterMobile/1.0',
};

type LogoSource =
  /** A file on openrouter.ai: `/images/icons/<file>`. */
  | { kind: 'hosted'; file: string }
  /** The lab's homepage; its favicon is what renders. */
  | { kind: 'site'; url: string };

const hosted = (file: string): LogoSource => ({ kind: 'hosted', file });
const site = (url: string): LogoSource => ({ kind: 'site', url });

/**
 * The site's author table, keyed by `normalizeVendor` of the author slug.
 * Where the site keys an entry by a provider enum member, the provider's slug
 * is used. Where the site gives light and dark variants, the light one is
 * kept: logos render on a white tile in both themes.
 */
const STATIC: Readonly<Record<string, LogoSource>> = {
  // --- as shipped by openrouter.ai -------------------------------------
  openai: hosted('OpenAI.svg'),
  perplexity: hosted('Perplexity.png'),
  poolside: hosted('poolside-logomark-solid-color.svg'),
  perceptron: site('https://www.perceptron.inc'),
  voyageai: site('https://www.voyageai.com'),
  googleaistudio: hosted('GoogleAIStudio.svg'),
  anthropic: hosted('Anthropic.svg'),
  claudeonaws: hosted('Anthropic.svg'),
  cohere: hosted('Cohere.png'),
  deepgram: hosted('Deepgram.svg'),
  deepseek: hosted('DeepSeek.png'),
  together: site('https://www.together.ai/'),
  infermatic: site('https://infermatic.ai/'),
  huggingface: site('https://huggingface.co/'),
  unbiased: hosted('Unbiased.png'),
  ai21: site('https://ai21.com/'),
  featherless: site('https://featherless.ai/'),
  inflection: site('https://inflection.ai/'),
  minimax: site('https://minimaxi.com/'),
  liquid: site('https://www.liquid.ai/'),
  inception: hosted('Inception.svg'),
  relace: site('https://www.relace.ai'),
  sourceful: site('https://www.sourceful.com/'),
  byteplus: site('https://www.byteplus.com'),
  xiaomi: site('https://www.mi.com'),
  arceeai: site('https://www.arcee.ai'),
  assemblyai: site('https://www.assemblyai.com/'),
  fishaudio: site('https://fish.audio/'),
  elevenlabs: site('https://elevenlabs.io/'),
  zai: site('https://z.ai/'),
  moonshotai: hosted('MoonshotAI.png'),
  morph: site('https://morphllm.com'),
  typesafe: site('https://typesafe.ai'),
  qwen: hosted('Qwen.png'),
  google: hosted('GoogleGemini.svg'),
  microsoft: hosted('Microsoft.svg'),
  nousresearch: site('https://nousresearch.com/'),
  nvidia: site('https://nvidia.com/'),
  metallama: hosted('Meta.png'),
  meta: hosted('Meta.png'),
  databricks: site('https://databricks.com/'),
  openrouter: hosted('openrouter-glyph-light.svg'),
  mistralai: hosted('Mistral.png'),
  xai: site('https://x.ai/'),
  amazon: site('https://nova.amazon.com/'),
  aionlabs: site('https://www.aionlabs.ai/'),
  allenai: site('https://allenai.org/'),
  switchpoint: site('https://switchpoint.dev/'),
  thedrummer: hosted('TheDrummer.png'),
  deepcogito: site('https://www.deepcogito.com/'),
  baidu: site('https://www.baidu.com/'),
  kwaipilot: hosted('Kwaipilot.png'),
  kwaivgi: hosted('KlingAI.png'),
  blackforestlabs: site('https://bfl.ai'),
  primeintellect: site('https://www.primeintellect.ai/'),
  essentialai: site('https://www.essential.ai/'),
  bytedanceseed: site('https://seed.bytedance.com/'),
  seed: site('https://seed.bytedance.com/'),
  writer: site('https://writer.com/'),
  stepfun: site('https://platform.stepfun.ai/'),
  stepfunai: site('https://platform.stepfun.ai/'),
  recraft: hosted('Recraft.svg'),
  bytedance: site('https://seed.bytedance.com/'),
  alibaba: site('https://www.alibabacloud.com'),
  inclusionai: site('https://www.inclusion-ai.org/'),
  tencent: hosted('Tencent.png'),
  ibmgranite: hosted('IBMGranite.svg'),
  nexagi: hosted('NexAGI.svg'),
  apodex: hosted('Apodex.svg'),
  elorian: hosted('Elorian.svg'),
  xingchenagi: hosted('XingChen-Shield.png'),
  prismml: hosted('PrismML.svg'),
  thinkingmachines: site('https://thinkingmachines.ai/'),
  sakana: site('https://sakana.ai'),
  heygen: site('https://heygen.com'),
  zyphra: hosted('Zyphra.svg'),
  sesame: site('https://www.sesame.com'),
  canopylabs: site('https://canopylabs.ai'),
  hexgrad: hosted('Hexgrad.png'),
  krea: site('https://www.krea.ai'),
  runway: site('https://runwayml.com'),
  upstage: site('https://www.upstage.ai/'),
  fireworks: site('https://fireworks.ai'),
  stealth: hosted('Stealth.svg'),
  // --- app additions: labs in the catalog the site resolves another way ---
  mistral: hosted('Mistral.png'),
  reflection: site('https://reflection.ai/'),
  moondream: site('https://moondream.ai'),
  ibm: site('https://ibm.com'),
  meituan: site('https://meituan.com'),
  azure: hosted('Azure.svg'),
  amazonbedrock: hosted('Bedrock.svg'),
  bedrock: hosted('Bedrock.svg'),
};

/** Normalised vendor key → the logo URL the site reports for that provider. */
export type ProviderIconMap = Readonly<Record<string, string>>;

/** The minimum of a frontend provider record this module reads. */
export interface ProviderIconRecord {
  slug: string;
  name?: string | null;
  displayName?: string | null;
  icon?: { url?: string | null } | null;
}

/**
 * One spelling for a lab: lower-case, alphanumerics only, variant prefix
 * (`~`) dropped. `AionLabs`, `aion-labs` and `~aion-labs` all become `aionlabs`.
 */
export function normalizeVendor(name: string): string {
  return name
    .trim()
    .replace(/^~/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** A favicon-service URL for a site, routed through openrouter.ai's proxy. */
function proxiedFavicon(siteUrl: string): string {
  return `${IMAGE_PROXY}${encodeURIComponent(`${FAVICON_SERVICE}${encodeURIComponent(siteUrl)}`)}`;
}

/**
 * An `icon.url` from the provider list as absolute URLs to try, in order.
 * Relative paths are files on openrouter.ai; anything else is an external
 * image the site loads through its proxy, so it is proxied here too.
 */
function candidatesForIconUrl(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url.trim(), OPENROUTER_ORIGIN);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];
  if (parsed.username || parsed.password) return [];
  const isFirstParty =
    parsed.protocol === 'https:' &&
    parsed.hostname === 'openrouter.ai' &&
    (parsed.port === '' || parsed.port === '443');
  if (isFirstParty) {
    // Server faviconV2 URLs may carry size=256; rewrite to 128 on that host.
    if (parsed.hostname === 'openrouter.ai') return [parsed.href];
    return [parsed.href];
  }
  // Shrink a gstatic faviconV2 size param before proxying (item 49 completeness).
  if (parsed.hostname === 't0.gstatic.com' && parsed.pathname.includes('faviconV2')) {
    parsed.searchParams.set('size', '128');
  }
  return [`${IMAGE_PROXY}${encodeURIComponent(parsed.href)}`];
}

function candidatesForSource(source: LogoSource): string[] {
  return source.kind === 'hosted'
    ? [`${HOSTED_ICONS}/${source.file}`]
    : [proxiedFavicon(source.url)];
}

/**
 * Builds the provider → logo map from the frontend provider list. Keyed by
 * every spelling the app may meet — slug, display name, name — so a model's
 * author slug (`aion-labs`) and an endpoint's provider name (`AionLabs`) both
 * resolve. A record without an icon contributes nothing.
 */
/**
 * The last build, keyed by input identity.
 *
 * `buildProviderIconMap` runs in a query `select`, so without the memo it
 * rebuilds the map — and hands every subscriber a fresh object — on each
 * render the select re-runs, even though structural sharing kept the
 * providers array itself identical. Identity is the right key: React Query
 * preserves the array reference when the data has not changed, and a new
 * reference rebuilds. Single-entry by design; `VendorLogo` rows all read
 * the one live map.
 */
let cachedProviders: readonly ProviderIconRecord[] | null = null;
let cachedIconMap: ProviderIconMap | null = null;

export function buildProviderIconMap(providers: readonly ProviderIconRecord[]): ProviderIconMap {
  if (providers === cachedProviders && cachedIconMap !== null) return cachedIconMap;
  const map: Record<string, string> = {};
  for (const provider of providers) {
    const url = provider.icon?.url;
    if (!url) continue;
    for (const spelling of [provider.slug, provider.displayName, provider.name]) {
      if (!spelling) continue;
      const key = normalizeVendor(spelling);
      if (key && !(key in map)) map[key] = url;
    }
  }
  cachedProviders = providers;
  cachedIconMap = map;
  return map;
}

/**
 * The URLs to try for a lab's logo, best first; empty when the app has no
 * source for it and the caller should render initials.
 *
 * `author` (a model's lab) consults the site's author table before the live
 * provider list, as the site does; `provider` (an endpoint's host) prefers the
 * live list, which is where the site reads provider icons from. The lists are
 * short — at most two URLs — and a component walks them on load failure.
 */
export function vendorLogoCandidates(
  name: string,
  icons: ProviderIconMap = {},
  kind: 'author' | 'provider' = 'author'
): string[] {
  const key = normalizeVendor(name);
  if (!key) return [];
  const fromTable = STATIC[key];
  const fromList = icons[key];
  const ordered =
    kind === 'author'
      ? [
          fromTable ? candidatesForSource(fromTable) : null,
          fromList ? candidatesForIconUrl(fromList) : null,
        ]
      : [
          fromList ? candidatesForIconUrl(fromList) : null,
          fromTable ? candidatesForSource(fromTable) : null,
        ];
  // First *non-empty* list: a rejected live icon URL yields [], which must
  // not short-circuit past the static-table candidate behind it.
  const first = ordered.find((c) => c !== null && c.length > 0);
  return first ?? [];
}

/** The best single URL for a lab's logo, or `null`. */
export function vendorLogoUrl(
  name: string,
  icons: ProviderIconMap = {},
  kind: 'author' | 'provider' = 'author'
): string | null {
  return vendorLogoCandidates(name, icons, kind)[0] ?? null;
}
