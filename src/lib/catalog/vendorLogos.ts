/**
 * Where a lab's logo comes from, in the site's order: (1) the hardcoded
 * author table `STATIC` (extracted from the site bundle; hosted files are
 * `/images/icons/…`, site entries are homepages whose favicon renders),
 * (2) the live provider list (`GET /api/frontend/v1/all-providers`, keyed by
 * slug and display name), (3) initials.
 *
 * Favicons load only through openrouter.ai's `image-proxy` — never directly
 * from Google — so the app talks to a single host, per the privacy summary.
 *
 * To refresh `STATIC`: find the site chunk defining the author-icon
 * component (search for `c.get(e.toLowerCase())`); `(0,l.r)("X.svg")` are
 * hosted files, `(0,l.e)("https://…")` homepages.
 */

export const FRONTEND_BASE_URL = 'https://openrouter.ai/api/frontend/v1';
const OPENROUTER_ORIGIN = 'https://openrouter.ai';
const HOSTED_ICONS = `${OPENROUTER_ORIGIN}/images/icons`;
const IMAGE_PROXY = `${FRONTEND_BASE_URL}/image-proxy?url=`;
const FAVICON_SERVICE =
  'https://t0.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=128&url=';

/** The proxy 403s OkHttp's default user agent, so logo requests name the app. */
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

/** The site's author table, keyed by `normalizeVendor` of the author slug. */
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
 * One spelling for a lab: lower-case, letters/numbers only (Unicode-aware,
 * so fully non-ASCII names still key), `~` dropped, NFC first so composed
 * and decomposed spellings key identically. Non-strings normalise to `''`.
 */
export function normalizeVendor(name: string): string {
  if (typeof name !== 'string') return '';
  return name
    .trim()
    .replace(/^~/, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * The one grapheme segmenter, built lazily once per process (construction
 * resolves ICU data; `initialsForVendor` runs on every logo mount). The
 * failure is cached too, so a runtime without `Intl.Segmenter` doesn't retry.
 */
let graphemeSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (graphemeSegmenter !== undefined) return graphemeSegmenter;
  try {
    graphemeSegmenter =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;
  } catch {
    graphemeSegmenter = null;
  }
  return graphemeSegmenter;
}

/**
 * The first grapheme cluster of a string (`Intl.Segmenter` where available,
 * else the first code point). ASCII fast path: a leading ASCII char followed
 * by ASCII (or nothing) is its own cluster, so plain slugs skip the segmenter.
 */
function firstGrapheme(value: string): string {
  if (!value) return '';
  if (value.charCodeAt(0) < 0x80 && (value.length === 1 || value.charCodeAt(1) < 0x80)) {
    return value.charAt(0);
  }
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    for (const part of segmenter.segment(value)) return part.segment;
    return '';
  }
  return Array.from(value)[0] ?? '';
}

/**
 * Two-letter monogram for the initials tile, memoized by raw label (bounded;
 * oldest evicted). Splits on non-letter/non-number runs (Unicode-aware);
 * falls back to the label's first grapheme, then `'?'` for an empty label.
 * Non-strings are treated as empty.
 */
const MAX_INITIALS_CACHE_ENTRIES = 256;
const initialsCache = new Map<string, string>();

export function initialsForVendor(label: string): string {
  const raw = typeof label === 'string' ? label : '';
  const cached = initialsCache.get(raw);
  if (cached !== undefined) return cached;
  const clean = raw.trim().replace(/^~/, '').normalize('NFC');
  const initials = clean
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => firstGrapheme(part).toUpperCase())
    .join('');
  const result = initials || firstGrapheme(clean).toUpperCase() || '?';
  if (initialsCache.size >= MAX_INITIALS_CACHE_ENTRIES) {
    const oldest = initialsCache.keys().next().value;
    if (oldest !== undefined) initialsCache.delete(oldest);
  }
  initialsCache.set(raw, result);
  return result;
}

/** A favicon-service URL for a site, routed through openrouter.ai's proxy. */
function proxiedFavicon(siteUrl: string): string {
  return `${IMAGE_PROXY}${encodeURIComponent(`${FAVICON_SERVICE}${encodeURIComponent(siteUrl)}`)}`;
}

/** One IP-literal label spelling: decimal digits (incl. octal) or `0x…` hex. */
function isNumberLikeLabel(label: string): boolean {
  return /^\d+$/.test(label) || /^0x[0-9a-f]+$/.test(label);
}

/**
 * Whether a lowercased, trailing-dot-stripped host must be denied on syntax
 * alone. Parser-independent on purpose: native's `URL` never normalises
 * IP spellings (`127.1`, `0x7f.1`, `0177.1`, `%31%32%37.0.0.1`) the way the
 * proxy's WHATWG fetcher does, so the raw spelling must be denied here.
 * Denies `%`, chars outside `[a-z0-9.-]`, hex labels, all-numeric hosts,
 * and hosts whose last label is numeric/hex-like (the IPv4 trigger).
 */
function hasDeniedHostSyntax(host: string): boolean {
  if (!host || host.includes('%')) return true;
  if (!/^[a-z0-9.-]+$/.test(host)) return true;
  const labels = host.split('.');
  if (labels.some((label) => label === '')) return true;
  if (labels.some((label) => /^0x[0-9a-f]+$/.test(label))) return true;
  if (labels.every(isNumberLikeLabel)) return true;
  return isNumberLikeLabel(labels[labels.length - 1] ?? '');
}

/**
 * The host as written in a raw URL string (lowercased, trailing dots
 * stripped), or `null` when it carries no authority. Checked alongside
 * `parsed.hostname` so native's un-normalised capture can't slip through.
 */
function rawHostFromUrlString(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  let rest: string;
  if (trimmed.startsWith('//')) {
    rest = trimmed.slice(2);
  } else {
    const schemeEnd = trimmed.indexOf('://');
    if (schemeEnd === -1) return null;
    rest = trimmed.slice(schemeEnd + 3);
  }
  let authorityEnd = rest.length;
  for (const separator of ['/', '?', '#', '\\']) {
    const idx = rest.indexOf(separator);
    if (idx !== -1 && idx < authorityEnd) authorityEnd = idx;
  }
  const authority = rest.slice(0, authorityEnd);
  const at = authority.lastIndexOf('@');
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  if (!hostPort) return null;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    const literal = close === -1 ? hostPort : hostPort.slice(0, close + 1);
    return literal.toLowerCase().replace(/\.+$/, '');
  }
  const colon = hostPort.indexOf(':');
  const host = colon === -1 ? hostPort : hostPort.slice(0, colon);
  return host ? host.toLowerCase().replace(/\.+$/, '') : null;
}

/**
 * Whether a parsed URL is a public `https:` URL safe to hand to the
 * image-proxy: no plaintext, credentials or odd ports; no localhost /
 * `.local` / `.internal` / literal-IP / single-label / metadata hosts.
 * `hasDeniedHostSyntax` covers the IP-literal spellings on both the parsed
 * host and the raw spelling.
 */
function isPublicHttpsUrl(parsed: URL, rawUrl?: string): boolean {
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  // Strip *all* trailing dots, so `localhost..` still reads as `localhost`.
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (host.includes(':') || host.startsWith('[')) return false;
  if (hasDeniedHostSyntax(host)) return false;
  if (rawUrl !== undefined) {
    const rawHost = rawHostFromUrlString(rawUrl);
    if (rawHost !== null && hasDeniedHostSyntax(rawHost)) return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (labels[0] === 'metadata' && labels[1] === 'google') return false;
  if ((labels[0] ?? '').startsWith('instance-data')) return false;
  return true;
}

/** How many nested `url=` layers a logo URL may carry and still validate. */
const MAX_PROXY_NESTING = 3;

/**
 * Validates one layer of a logo URL recursively (bounded by
 * `MAX_PROXY_NESTING`), rewriting the favicon size in place. Every `url=`
 * layer — proxy or `faviconV2` — must itself be a public `https:` URL (or a
 * first-party one), so the layer the proxy fetches is the layer checked.
 */
function validateIconUrlLayer(parsed: URL, depth: number, rawUrl?: string): boolean {
  if (depth > MAX_PROXY_NESTING) return false;
  // First-party only when the host as written agrees; a respelling that
  // merely normalises to `openrouter.ai` goes through the public checks.
  const rawHost = rawUrl !== undefined ? rawHostFromUrlString(rawUrl) : null;
  const isFirstParty =
    parsed.hostname === 'openrouter.ai' && (rawHost === null || rawHost === 'openrouter.ai');
  if (isFirstParty) {
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;
  } else if (!isPublicHttpsUrl(parsed, rawUrl)) {
    return false;
  }
  const isFavicon = parsed.pathname.includes('faviconV2');
  if (isFavicon && (isFirstParty || parsed.hostname === 't0.gstatic.com')) {
    parsed.searchParams.set('size', '128');
  }
  if (!isFavicon && !parsed.pathname.includes('image-proxy')) return true;
  const innerRaw = parsed.searchParams.get('url');
  if (!innerRaw) return true;
  if (innerRaw.length > 2048) return false;
  let inner: URL;
  try {
    inner = new URL(innerRaw);
  } catch {
    return false;
  }
  if (!validateIconUrlLayer(inner, depth + 1, innerRaw)) return false;
  parsed.searchParams.set('url', inner.href);
  return true;
}

/**
 * An `icon.url` as absolute URLs to try. Relative paths are first-party;
 * external images are proxied. Only validated `https:` URLs, length-capped.
 */
function candidatesForIconUrl(url: string): string[] {
  if (typeof url !== 'string') return [];
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048) return [];
  let parsed: URL;
  try {
    parsed = new URL(trimmed, OPENROUTER_ORIGIN);
  } catch {
    return [];
  }
  // On native, malformed `%` escapes / lone surrogates throw `URIError` on
  // the accesses below (Node's URL never does); fall back instead of throwing
  // out of the render-path call.
  try {
    if (!validateIconUrlLayer(parsed, 0, trimmed)) return [];
    const rawHost = rawHostFromUrlString(trimmed);
    if (parsed.hostname === 'openrouter.ai' && (rawHost === null || rawHost === 'openrouter.ai')) {
      return [parsed.href];
    }
    return [`${IMAGE_PROXY}${encodeURIComponent(parsed.href)}`];
  } catch {
    return [];
  }
}

function candidatesForSource(source: LogoSource): string[] {
  return source.kind === 'hosted'
    ? [`${HOSTED_ICONS}/${source.file}`]
    : [proxiedFavicon(source.url)];
}

/**
 * Builds the provider → logo map, keyed by slug, display name and name.
 * Two passes so a slug always wins over another provider's display name.
 * Memoized on the providers array identity (single-entry): it runs in a
 * query `select`, so a rebuild would hand subscribers a fresh object.
 * Non-string spellings and blank icon URLs are skipped, never thrown.
 */
let cachedProviders: readonly ProviderIconRecord[] | null = null;
let cachedIconMap: ProviderIconMap | null = null;

export function buildProviderIconMap(providers: readonly ProviderIconRecord[]): ProviderIconMap {
  if (providers === cachedProviders && cachedIconMap !== null) return cachedIconMap;
  const map: Record<string, string> = Object.create(null) as Record<string, string>;
  const put = (spelling: string | null | undefined, url: string, overwrite = false) => {
    if (typeof spelling !== 'string' || !spelling) return;
    const key = normalizeVendor(spelling);
    if (key && (overwrite || !Object.hasOwn(map, key))) map[key] = url;
  };
  for (const provider of providers) {
    const url = provider.icon?.url;
    if (typeof url === 'string' && url.trim()) put(provider.slug, url.trim());
  }
  for (const provider of providers) {
    const url = provider.icon?.url;
    if (typeof url !== 'string' || !url.trim()) continue;
    put(provider.displayName, url.trim());
    put(provider.name, url.trim());
  }
  cachedProviders = providers;
  cachedIconMap = map;
  return map;
}

/**
 * The URLs to try for a lab's logo, best first; empty ⇒ render initials.
 * `author` prefers the static table, `provider` the live list. Memoized per
 * icons-map identity. A throw from either source degrades to the other.
 */
let candidateCache = new WeakMap<object, Map<string, string[]>>();
export function vendorLogoCandidates(
  name: string,
  icons: ProviderIconMap = {},
  kind: 'author' | 'provider' = 'author'
): string[] {
  const key = normalizeVendor(name);
  if (!key) return [];
  const cacheKey = `${kind}:${key}`;
  let byKey = candidateCache.get(icons);
  if (byKey) {
    const hit = byKey.get(cacheKey);
    if (hit) return hit;
  }
  const fromTable = Object.hasOwn(STATIC, key) ? STATIC[key] : undefined;
  const fromList = Object.hasOwn(icons, key) ? icons[key] : undefined;
  const safeCandidates = (produce: () => string[]): string[] => {
    try {
      return produce();
    } catch {
      return [];
    }
  };
  const tableCandidates = fromTable ? safeCandidates(() => candidatesForSource(fromTable)) : [];
  const listCandidates = fromList ? safeCandidates(() => candidatesForIconUrl(fromList)) : [];
  const ordered =
    kind === 'author' ? [tableCandidates, listCandidates] : [listCandidates, tableCandidates];
  const out: string[] = [];
  for (const list of ordered) for (const u of list) if (!out.includes(u)) out.push(u);
  if (!byKey) {
    byKey = new Map();
    candidateCache.set(icons, byKey);
  }
  byKey.set(cacheKey, out);
  return out;
}

/**
 * URIs whose mark loaded once, across instances (bounded FIFO; evicted on
 * error). In this leaf module so the Delete-all wipe can clear it without
 * an import cycle through `VendorLogo`.
 */
export const LOADED_URIS = new Set<string>();
const LOADED_URI_LIMIT = 200;
export function markLoaded(uri: string): void {
  LOADED_URIS.delete(uri);
  LOADED_URIS.add(uri);
  while (LOADED_URIS.size > LOADED_URI_LIMIT) {
    const first = LOADED_URIS.values().next().value;
    if (!first) break;
    LOADED_URIS.delete(first);
  }
}
export function evictLoaded(uri: string): void {
  LOADED_URIS.delete(uri);
}

/**
 * Bumped by {@link clearVendorLogoCaches}; folded into mounted tiles'
 * candidate keys so a clear drops their loaded latch on the next render.
 */
let loadedEpochValue = 0;

/** The current loaded-cache epoch, for folding into a candidate key. */
export function loadedEpoch(): number {
  return loadedEpochValue;
}

/**
 * Forget every logo memo (loaded URIs, provider-icon map, candidates) and
 * bump {@link loadedEpoch}, so no memo outlives the image caches the wipe
 * clears. Called by the Delete-all wipe.
 */
export function clearVendorLogoCaches(): void {
  LOADED_URIS.clear();
  loadedEpochValue += 1;
  cachedProviders = null;
  cachedIconMap = null;
  candidateCache = new WeakMap<object, Map<string, string[]>>();
}
