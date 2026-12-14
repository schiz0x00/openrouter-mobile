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
 *
 * The character class is Unicode-aware (`\p{L}`/`\p{N}` with the `u` flag),
 * not ASCII `[a-z0-9]`: a provider whose display name is entirely non-ASCII
 * (CJK, Arabic, Cyrillic, …) used to normalise to `''` on *both* the build
 * and lookup side, so no spelling could ever resolve and the tile fell back
 * to `'?'` initials. NFC first, so a composed `é` and a decomposed
 * `e` + combining accent — the same name arriving from two sources — key
 * identically instead of differing by a stripped combining mark.
 */
export function normalizeVendor(name: string): string {
  // Runtime defence: a numeric/object slug from a malformed provider record
  // must normalise to no key, never throw `name.trim is not a function` in
  // every VendorLogo that reads the map.
  if (typeof name !== 'string') return '';
  return name
    .trim()
    .replace(/^~/, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * The one grapheme segmenter, created lazily and then reused.
 *
 * Constructing an `Intl.Segmenter` resolves ICU locale data and costs orders
 * of magnitude more than the string work around it — the same reason
 * `lib/format/numbers.ts` caches its `Intl.NumberFormat` instances. This runs
 * in the logo row-mount path (`initialsForVendor` per vendor, on every scroll
 * and re-render), so the segmenter is built at most once per process. The
 * failure is cached too (`null`): on a runtime without `Intl.Segmenter`
 * (older Hermes/Android) every call previously paid a thrown-and-caught
 * `TypeError` on top of the construction attempt.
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
 * The first grapheme cluster of a string: `Intl.Segmenter` where the runtime
 * has it (a ZWJ emoji sequence or a combining sequence stays whole), falling
 * back to the first code point, which is never a lone UTF-16 surrogate.
 *
 * ASCII fast path: a leading ASCII character followed by another ASCII
 * character (or nothing) is its own grapheme cluster — every code point that
 * could extend a cluster (combining marks, ZWJ, variation selectors, emoji
 * modifiers, prepend characters) is non-ASCII, so plain slugs never touch
 * the segmenter at all.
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
 * Two-letter monogram for a vendor slug/name, for the initials tile.
 *
 * Mirrors `normalizeVendor`'s Unicode-aware alphabet: the label splits on
 * every run of non-letter/non-number characters, so a fully non-ASCII name
 * (`中文实验室`, an Arabic or Cyrillic provider name) yields its leading
 * letters instead of splitting away to nothing. When no letter/number part
 * exists at all (an emoji-led or punctuation-only label), the fallback is
 * the first grapheme of the trimmed label — still a real initial, where
 * `'?'` is reserved for a genuinely empty label.
 */
/**
 * Bounded memo for `initialsForVendor`, keyed by the raw label.
 *
 * `VendorLogo` derives initials inline in render — on every mount while a
 * logo loads and permanently for initials-only vendors — so the same vendor
 * strings recur constantly. The catalog's vendor set is small and finite;
 * the cap is a belt-and-braces bound so a hostile or ever-changing label
 * stream cannot grow this without limit (oldest entry evicted first).
 */
const MAX_INITIALS_CACHE_ENTRIES = 256;
const initialsCache = new Map<string, string>();

export function initialsForVendor(label: string): string {
  // Same runtime defence as `normalizeVendor`: a non-string label is an
  // empty one (`'?'` below), not a throw.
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

/**
 * Whether a parsed URL is a public `https:` URL safe to hand to the
 * image-proxy. Plaintext `http:` is rejected for every host: the proxy
 * fetching it server-side would be a cleartext leg a network attacker could
 * use to substitute a lab mark. Literal IPs (dotted, integer and hex forms),
 * IPv6 literals, `localhost` and `.local`/`.internal` names are rejected so
 * the proxy can never be aimed at an internal address. The hostname must be
 * a dotted FQDN: a single-label name (`instance-data`, `metadata`) is a
 * resolver-relative name that can resolve link-locally, and the cloud
 * metadata spellings (`metadata.google`, `instance-data.*`) are denied
 * outright — they are dotted or not, they are never a lab's icon host.
 */
/**
 * One label's worth of an IP-literal spelling: decimal digits (which also
 * covers the octal spellings, `0177`) or a `0x…` hex token.
 */
function isNumberLikeLabel(label: string): boolean {
  return /^\d+$/.test(label) || /^0x[0-9a-f]+$/.test(label);
}

/**
 * Whether an already-lowercased, trailing-dot-stripped host must be denied
 * on syntax alone, without trusting any URL parser's normalisation.
 *
 * This is parser-independent on purpose. On native there is no WHATWG
 * parser: React Native's Blob `URL` captures `hostname` with a raw regex
 * over the string — no IPv4 normalisation, no percent-decoding — so the
 * spellings a WHATWG fetcher (the server side of our image proxy) reads as
 * an IP literal arrive here un-normalised: `127.1`, `127.0.1`, `0.0`,
 * `169.254.43518`, `0x7f.0.0.1`, `0x7f.1`, `0177.1`, `%31%32%37.0.0.1`. The
 * dotted-quad / single-integer checks elsewhere in `isPublicHttpsUrl` match
 * none of those whole-host patterns, so they passed and were sent raw to
 * the proxy, whose fetcher then normalised them to `127.0.0.1` /
 * `169.254.169.254` — blind SSRF through our own proxy. Jest/Node cannot
 * see this (its WHATWG parser normalises first), which is why the predicate
 * is applied to the raw host string as well as to `parsed.hostname`.
 *
 * Denied here: any `%` (percent-encoded host bytes are never a lab's icon
 * host), any character outside `[a-z0-9.-]` (brackets, underscores,
 * controls and non-ASCII raw spellings — a punycode host, the form a WHATWG
 * parser produces, is plain ASCII and still passes), any hex label,
 * every-label-numeric hosts, and — the WHATWG IPv4 trigger — any host whose
 * *last* label is numeric/hex-like (`127.1`, `169.254.43518`, `0177.1`): no
 * real TLD is numeric, so this costs no legitimate host.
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
 * The host as written in a raw URL string, lowercased with trailing dots
 * stripped — or `null` when the string carries no authority (a relative
 * path resolved against a base, or a scheme with no `//`). Userinfo is
 * dropped at the last `@`; an IPv6 literal keeps its brackets so the syntax
 * check rejects it on sight. Extracting from the raw string (rather than
 * trusting `parsed.hostname`) is what covers both native's un-normalised
 * regex capture and any with-base mangling `new URL(raw, base)` may do:
 * `isPublicHttpsUrl` checks this spelling *and* the parsed one.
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

function isPublicHttpsUrl(parsed: URL, rawUrl?: string): boolean {
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  // Strip *all* trailing dots, not one: `localhost..` must still read as
  // `localhost` to the checks below (a single legal FQDN dot passes too).
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (host.includes(':') || host.startsWith('[')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) return false;
  // Parser-independent syntax denial, on the parsed host and — when the
  // caller still has the raw string (the direct icon URL, and every nested
  // `url=` layer) — on the host exactly as written there. See
  // `hasDeniedHostSyntax`: this is the check native's raw hostname regex
  // cannot bypass with a short/hex/octal/percent-encoded IP spelling.
  if (hasDeniedHostSyntax(host)) return false;
  if (rawUrl !== undefined) {
    const rawHost = rawHostFromUrlString(rawUrl);
    if (rawHost !== null && hasDeniedHostSyntax(rawHost)) return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  // An empty label (`.metadata.google`, `metadata..google`,
  // `.instance-data.example.com`) names the same host to a resolver that
  // treats stray dots as root-relative markers, while defeating every
  // exact/suffix/label check above — reject the respelling outright.
  if (labels.some((label) => label === '')) return false;
  if (labels[0] === 'metadata' && labels[1] === 'google') return false;
  if ((labels[0] ?? '').startsWith('instance-data')) return false;
  return true;
}

/** How many nested `url=` layers a logo URL may carry and still validate. */
const MAX_PROXY_NESTING = 3;

/**
 * Validates one layer of a logo URL, recursively, normalising the favicon
 * size in place. Returns `false` when *any* layer is not a public `https:`
 * URL (or an `https:` first-party URL), so the layer the proxy will actually
 * fetch is always the layer that was checked.
 *
 * The recursion is the fix for the unwrap-one-layer hole: validation used to
 * inspect a single inner URL and short-circuit any first-party inner, so a
 * double-nested proxy (`image-proxy?url=<image-proxy?url=<http://169.…>>`)
 * validated live, and a `faviconV2` URL's own `url=` parameter — the actual
 * Google fetch target — was never inspected at all, only its size rewritten.
 * Now every `url=` layer is followed (bounded by `MAX_PROXY_NESTING`):
 * an `image-proxy` layer's inner target, and a `faviconV2` layer's inner
 * target, must each validate in their own right. A layer failing — private,
 * literal-IP, single-label/metadata host, plaintext, credentials, odd port,
 * unparseable, or nested past the bound — rejects the whole URL.
 */
function validateIconUrlLayer(parsed: URL, depth: number, rawUrl?: string): boolean {
  if (depth > MAX_PROXY_NESTING) return false;
  // First-party only when the host *as written* agrees: a raw spelling that
  // normalises (or, on native, is mangled by a with-base parse) to
  // `openrouter.ai` over a different written authority must go through the
  // public-URL checks instead of the first-party shortcut.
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
 * An `icon.url` from the provider list as absolute URLs to try, in order.
 * Relative paths are files on openrouter.ai; anything else is an external
 * image the site loads through its proxy, so it is proxied here too. Only
 * `https:` URLs are accepted (see `isPublicHttpsUrl`), length-capped so a
 * hostile provider record cannot hand the proxy an unbounded URL.
 */
function candidatesForIconUrl(url: string): string[] {
  if (typeof url !== 'string') return [];
  // Trimmed first, emptiness second: an all-whitespace `icon.url` used to
  // parse as `new URL('', origin)` — the openrouter.ai homepage as a
  // first-party "icon" — and burn a homepage-HTML load (and the initials
  // fallback behind it) on a URL that never named an image.
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048) return [];
  let parsed: URL;
  try {
    parsed = new URL(trimmed, OPENROUTER_ORIGIN);
  } catch {
    return [];
  }
  // Everything after the parse is inside the try too. On native the parse
  // succeeding proves nothing about the accesses below: RN's
  // `URLSearchParams` decodeURIComponent's every pair up front, so a
  // malformed `%` escape in a proxy/favicon `url=` throws `URIError` the
  // moment `searchParams` is touched inside `validateIconUrlLayer`, and a
  // lone surrogate in the URL (the record sanitiser strips controls, not
  // D800–DFFF) throws in `encodeURIComponent(parsed.href)`. Both used to
  // propagate out of `VendorLogo`'s render and blank every logo for that
  // vendor — crash-looping on relaunch while the malformed record is
  // persisted — instead of falling back to initials/the static table like
  // every other malformed record. Node's URL never throws either way (it
  // tolerates bad percents and replaces surrogates with U+FFFD), so this
  // hole is invisible in Jest without an RN-simulating stub.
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
  const map: Record<string, string> = Object.create(null) as Record<string, string>;
  const put = (spelling: string | null | undefined, url: string, overwrite = false) => {
    // A numeric/object slug, display name or name skips its row instead of
    // throwing inside `normalizeVendor` — one malformed provider record
    // must not blank every logo on screen.
    if (typeof spelling !== 'string' || !spelling) return;
    const key = normalizeVendor(spelling);
    if (key && (overwrite || !Object.hasOwn(map, key))) map[key] = url;
  };
  // Whitespace-only icon URLs are rejected here as well as in
  // `candidatesForIconUrl`: a truthy `' '` used to be recorded as a provider's
  // icon and only fail later, after the homepage-as-image load.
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
 * The URLs to try for a lab's logo, best first; empty when the app has no
 * source for it and the caller should render initials.
 *
 * `author` (a model's lab) consults the site's author table before the live
 * provider list, as the site does; `provider` (an endpoint's host) prefers the
 * live list, which is where the site reads provider icons from. Both sources
 * contribute a candidate (typically one URL each), flattened best-first and
 * deduplicated; a component walks the list on load failure before falling
 * back to initials.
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
  // Each source is built behind its own guard: `candidatesForIconUrl`
  // already swallows native URL throws, but a throw from either side must
  // degrade to the other source (a malformed live-list URL falls back to
  // the static table and vice versa), never out of this render-path call.
  const safeSourceCandidates = (produce: () => string[]): string[] => {
    try {
      return produce();
    } catch {
      return [];
    }
  };
  const ordered =
    kind === 'author'
      ? [
          fromTable ? safeSourceCandidates(() => candidatesForSource(fromTable)) : [],
          fromList ? safeSourceCandidates(() => candidatesForIconUrl(fromList)) : [],
        ]
      : [
          fromList ? safeSourceCandidates(() => candidatesForIconUrl(fromList)) : [],
          fromTable ? safeSourceCandidates(() => candidatesForSource(fromTable)) : [],
        ];
  const out: string[] = [];
  for (const list of ordered) for (const u of list) if (!out.includes(u)) out.push(u);
  if (!byKey) {
    byKey = new Map();
    candidateCache.set(icons, byKey);
  }
  byKey.set(cacheKey, out);
  return out;
}

/* ------------------------------------------------- loaded-mark cache -- */

/**
 * URIs whose mark finished loading once, across every instance. A cached
 * mark renders with the initials already down (see `VendorLogo`'s
 * `showInitials`), so a recycled/remounted cell does not replay the
 * initials → onLoad flip and crossfade. Bounded FIFO (oldest evicted past
 * the cap; a re-load refreshes recency), and a URI that later errors is
 * evicted so a dead candidate is never served from memory as if it were on
 * screen.
 *
 * This cache — and every other logo memo in this module — lives here, in a
 * leaf module with no imports, so the Delete-all wipe
 * (`lib/storage/clearAll`) can clear it without the import cycle
 * `clearAll → VendorLogo → hooks/queries → clearAll`.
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
 * Bumped by {@link clearVendorLogoCaches} and folded into every mounted
 * `VendorLogo` instance's `candidateKey` (via {@link loadedEpoch}). That
 * fold is what makes a clear reach mounted tiles on their next render:
 * their keyed loaded/failed state was recorded under the old epoch, so it
 * mismatches, the loaded latch drops, and the initials come back behind
 * the re-loading image instead of a blank plate.
 */
let loadedEpochValue = 0;

/** The current loaded-cache epoch, for folding into a candidate key. */
export function loadedEpoch(): number {
  return loadedEpochValue;
}

/**
 * Forget every logo memo this module holds, in one entry point. The
 * Delete-all wipe (`lib/storage/clearAll`, step 3c) clears expo-image's
 * memory and disk caches but cannot reach module-level state — and a memo
 * that outlives the caches it describes is a lie: every remounted cell
 * would skip its initials (`showInitials` false, `markLoadedOnce` true,
 * bypassing the focus gate) while re-downloading over a slow radio, and
 * offline tiles would sit blank until each load errors. So the clear
 * empties {@link LOADED_URIS} (and bumps {@link loadedEpoch} for mounted
 * instances), drops the provider-icon map memo
 * (`cachedProviders`/`cachedIconMap`, so the next build re-reads the live
 * provider list instead of handing back the pre-wipe map), and swaps
 * `candidateCache` for a fresh `WeakMap` so no memoised candidate list
 * survives either. Public logos only — nothing credential-derived is here.
 */
export function clearVendorLogoCaches(): void {
  LOADED_URIS.clear();
  loadedEpochValue += 1;
  cachedProviders = null;
  cachedIconMap = null;
  candidateCache = new WeakMap<object, Map<string, string[]>>();
}
