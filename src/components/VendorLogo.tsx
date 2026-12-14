/**
 * A lab's logo, with initials behind it.
 *
 * Renders the real mark where `vendorLogoCandidates` has one and the letter
 * initials everywhere else — and *underneath* the image while it loads or if
 * every candidate fails, so a row never shows an empty tile (or a flash of
 * the tile ground) before the mark arrives.
 *
 * The tile chrome is a dark muted ground (`surfaceElevated` with a
 * `borderStrong` outline) at every size — the old pure-white *tile* read as
 * a rendering bug against the near-black surfaces in dark theme
 * (design-system#15) — but the glyph itself sits on a fixed white inner
 * plate. Most hosted marks are black on transparent (OpenAI, Anthropic,
 * Inception) and many favicons are dark glyphs drawn for a light browser
 * tab; black on the dark tile is ~1.19:1, so on the tile ground alone those
 * logos effectively vanish in dark theme. The plate keeps the dark chrome
 * and guarantees the light ground every mark was drawn for, in both themes.
 * The initials behind the image are this component's own, scaled by `size`
 * (capped), because the shared `Avatar` is fixed-size type; sitting on the
 * plate, they are always set in the plate's fixed dark ink.
 *
 * Lives beside `ManagementGate` rather than in `components/ui` because it
 * knows where OpenRouter keeps its icons; the design system does not.
 */

import { Image } from 'expo-image';
import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { useProviderIcons } from '../hooks/queries';
import { useIsOnline, useTabFocused } from '../hooks/useTabWarm';
import {
  LOGO_REQUEST_HEADERS,
  initialsForVendor,
  vendorLogoCandidates,
  type ProviderIconMap,
} from '../lib/catalog/vendorLogos';
import { useReduceMotion, useTheme } from '../theme/ThemeProvider';
import { Text } from './ui/Text';

/** Browsers set their own agent and refuse a script's; native needs ours. */
const REQUEST_HEADERS = Platform.OS === 'web' ? undefined : LOGO_REQUEST_HEADERS;

/**
 * The fixed light ground behind the glyph, and the ink for initials on it.
 * Deliberately not theme tokens: the plate is white in both themes because
 * the marks are drawn for white, and the initials on it are the one place a
 * fixed near-black ink is correct in both themes.
 */
const PLATE_COLOR = '#FFFFFF';
const PLATE_INK = '#09090B';

/**
 * URIs whose mark finished loading once, across every instance. A cached
 * mark renders with the initials already down (see `showInitials`), so a
 * recycled/remounted cell does not replay the initials → onLoad flip and
 * crossfade. Bounded FIFO (oldest evicted past the cap; a re-load refreshes
 * recency), and a URI that later errors is evicted so a dead candidate is
 * never served from memory as if it were on screen.
 */
const LOADED_URIS = new Set<string>();
const LOADED_URI_LIMIT = 200;
function markLoaded(uri: string) {
  LOADED_URIS.delete(uri);
  LOADED_URIS.add(uri);
  while (LOADED_URIS.size > LOADED_URI_LIMIT) {
    const first = LOADED_URIS.values().next().value;
    if (!first) break;
    LOADED_URIS.delete(first);
  }
}
function evictLoaded(uri: string) {
  LOADED_URIS.delete(uri);
}

export interface VendorLogoProps {
  /** Author slug (`aion-labs`), provider name (`AionLabs`) or either with `~`. */
  vendor: string;
  /** `author` for a model's lab, `provider` for an endpoint's host. */
  kind?: 'author' | 'provider';
  size?: number;
  style?: StyleProp<ViewStyle>;
  /**
   * The provider-icon map, hoisted by the caller. When provided, this logo
   * never subscribes to the provider-icons query itself — in a list of a
   * hundred logos that is one map build instead of a hundred observers each
   * rebuilding the same map on the same tick (performance#6). When omitted,
   * the internal subscribing fallback serves non-list uses.
   */
  icons?: ProviderIconMap;
  /** Crossfade ms for the mark (0 in list rows). Defaults to 120. */
  transitionMs?: number;
  /**
   * Hoisted tab-focus / online signals from the screen root. When BOTH are
   * supplied this logo subscribes to neither signal itself — a list of fifty
   * logos otherwise registers fifty focus/online listeners that all fire (and
   * re-render every tile, unmounting each native image) on every tab switch
   * and reconnect. Pass both, or neither (the subscribing fallback serves
   * non-list uses); passing one still subscribes for the other.
   */
  focused?: boolean;
  online?: boolean;
}

export function VendorLogo(props: VendorLogoProps) {
  // Two components, not a conditional hook: when `icons` is provided the
  // subscribing component must not mount at all, and hooks cannot be called
  // conditionally. Choosing the component by prop keeps the "never
  // subscribe" half of the contract structural rather than incidental.
  if (props.icons !== undefined) {
    return <VendorLogoWithIcons icons={props.icons} {...props} />;
  }
  return <VendorLogoSubscribed {...props} />;
}

type ResolvedVendorLogoProps = VendorLogoProps & { icons: ProviderIconMap };

function VendorLogoSubscribed(props: Omit<VendorLogoProps, 'icons'>) {
  const icons = useProviderIcons();
  return <VendorLogoWithIcons {...props} icons={icons} />;
}

/**
 * Resolves the focus/online signals without a conditional hook: a caller
 * that hoisted both onto the screen root gets a subscription-free logo;
 * anyone else mounts the signalling wrapper, which reads the hooks once and
 * still honours a single hoisted prop for the signal it supplied.
 */
function VendorLogoWithIcons(props: ResolvedVendorLogoProps) {
  const { focused, online } = props;
  if (focused !== undefined && online !== undefined) {
    return <VendorLogoCore {...props} focused={focused} online={online} />;
  }
  return <VendorLogoSignalled {...props} />;
}

function VendorLogoSignalled(props: ResolvedVendorLogoProps) {
  const subscribedFocused = useTabFocused();
  const subscribedOnline = useIsOnline();
  return (
    <VendorLogoCore
      {...props}
      focused={props.focused ?? subscribedFocused}
      online={props.online ?? subscribedOnline}
    />
  );
}

type CoreVendorLogoProps = Omit<ResolvedVendorLogoProps, 'focused' | 'online'> & {
  focused: boolean;
  online: boolean;
};

function VendorLogoCore({
  vendor,
  kind = 'author',
  size = 36,
  style,
  icons,
  transitionMs,
  focused,
  online,
}: CoreVendorLogoProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  // Memoised inside `vendorLogos` by (icons-map identity, kind, normalised
  // vendor), so a remounted/scrolled cell does not re-run the URL parsing
  // and proxy encoding for the same map.
  const candidates = vendorLogoCandidates(vendor, icons, kind);
  // Keyed by the candidate list as well as the vendor (#16): a refreshed
  // provider-icons map changes the URIs on offer, and that change must
  // re-enable loading — otherwise a URI that transiently failed stays
  // blocked for this vendor until an offline → online flap, even though
  // the retry would now go through a different candidate chain. While the
  // list is unchanged the key is stable, so failed URIs stay blocked
  // within the cycle; the offline → online reset below still applies.
  const candidateKey = `${kind}:${vendor}:${candidates.join('|')}`;
  const [failedState, setFailedState] = useState<{ key: string; uris: ReadonlySet<string> }>({
    key: candidateKey,
    uris: new Set(),
  });
  const failedUris = failedState.key === candidateKey ? failedState.uris : EMPTY_SET;
  const uri = candidates.find((c) => !failedUris.has(c));
  // Keyed by candidate, exactly like `failedState`: a bare loaded URI would
  // survive a recycled cell changing vendor (A → B → A), and if A's URI was
  // evicted from `LOADED_URIS` meanwhile (FIFO cap, or another instance's
  // onError for the same URI) the remounted A would render no initials behind
  // its not-yet-loaded image — a blank plate. Clearing on key mismatch (the
  // render-phase adjust-state pattern) folds that case back onto the
  // `LOADED_URIS` check below, which is the cross-instance truth.
  const [loadedState, setLoadedState] = useState<{ key: string; uri: string } | null>(null);
  if (loadedState && loadedState.key !== candidateKey) {
    setLoadedState(null);
  }
  const loadedUri = loadedState?.key === candidateKey ? loadedState.uri : null;
  const wasOnlineRef = useRef(online);
  useEffect(() => {
    if (!wasOnlineRef.current && online) {
      setFailedState({ key: candidateKey, uris: new Set() });
      setLoadedState(null);
    }
    wasOnlineRef.current = online;
  }, [online, candidateKey]);
  const showInitials = uri === undefined || (loadedUri !== uri && !LOADED_URIS.has(uri));
  // The focus gate exists to avoid loading marks for unseen tabs; once a mark
  // has decoded (this instance or any other) it is latched — blurring must
  // not unmount the native image only for the next focus to remount and
  // re-decode it mid-transition.
  const markLoadedOnce = uri !== undefined && (loadedUri === uri || LOADED_URIS.has(uri));

  // The mark is inset by a sixth of the tile on each side, which is roughly
  // where a favicon's own padding puts it and keeps a square logo from
  // touching the rounded corners. The white plate is exactly the glyph box
  // (`size − 2·inset`), not a wider tile: the plate exists only to give
  // black-on-transparent marks a light ground, and a plate wider than the
  // glyph read as a dotted field of white squircles down a dark list.
  const inset = Math.round(size / 6);
  const plateSize = size - inset * 2;

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: size / 3,
          backgroundColor: theme.colors.surfaceElevated,
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
        },
        style,
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      // RNW ignores the native hiding props, so the initials text and the
      // expo-image `<img>` would otherwise leak into the web accessibility
      // tree as stray stops (the `Avatar` fix, mirrored).
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      {/* The white inner plate: the fixed light ground the glyph (and the
          initials, while it loads) sit on in both themes. */}
      <View
        style={{
          position: 'absolute',
          top: inset,
          left: inset,
          width: plateSize,
          height: plateSize,
          // Concentric with the tile: tile radius (`size / 3`) minus the
          // inset (`size / 6`) on every side, so the ring between tile edge
          // and plate is even all the way round instead of ~6dp on the sides
          // and ~3dp on the diagonals.
          borderRadius: size / 6,
          backgroundColor: PLATE_COLOR,
        }}
      />
      {/* Initials absolutely behind the image, on the plate: they are what a
          loading or failed tile shows, so there is no empty-tile beat and
          no ground flash while the mark decodes. The ink is the plate's
          fixed dark — the theme's secondary tone is unreadable on white in
          dark theme and would vanish exactly like the glyph did. */}
      {showInitials ? (
        <View style={[styles.initials, { borderRadius: size / 3 }]}>
          <Text
            variant={initialVariantForSize(size)}
            style={{ color: PLATE_INK, fontWeight: '700' }}
            numberOfLines={1}
            allowFontScaling={false}
          >
            {initialsForVendor(vendor)}
          </Text>
        </View>
      ) : null}
      {uri && (focused || markLoadedOnce) ? (
        <Image
          source={{ uri, headers: REQUEST_HEADERS }}
          // Defence in depth for the tile's hiding (native + web aria-hidden
          // above): the mark itself is never an accessibility stop.
          accessible={false}
          alt=""
          style={{
            width: size - inset * 2,
            height: size - inset * 2,
            // Same concentric radius as the plate: expo-image's corners are
            // square, so without this an opaque favicon paints sharp 90°
            // corners over the rounded plate.
            borderRadius: size / 6,
          }}
          contentFit="contain"
          cachePolicy="memory-disk"
          // A short crossfade from the initials, unless Reduce Motion asks
          // for no movement at all (design-system#15).
          transition={reduceMotion ? 0 : (transitionMs ?? 120)}
          // Cell-reuse identity: without it a recycled list tile can briefly
          // show the previous vendor's mark (performance#8).
          recyclingKey={uri}
          onLoad={() => {
            markLoaded(uri);
            setLoadedState({ key: candidateKey, uri });
          }}
          onError={() => {
            // A URI that errors must not stay in the cross-instance loaded
            // set, or the next mount would skip its initials for a mark
            // that is not actually on screen.
            evictLoaded(uri);
            setFailedState((prev) => {
              const base = prev.key === candidateKey ? prev.uris : EMPTY_SET;
              const next = new Set(base);
              next.add(uri);
              return { key: candidateKey, uris: next };
            });
          }}
        />
      ) : null}
    </View>
  );
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/**
 * The monogram type step for a tile size, capped: caption (13pt) is sized
 * for the default 36pt tile and below; larger tiles step up so a 48pt
 * model-detail hero does not carry tiny letters, and `title2` is the ceiling
 * so two initials still fit the tile at any size a caller passes.
 */
function initialVariantForSize(size: number): 'micro' | 'caption' | 'headline' | 'title2' {
  if (size < 28) return 'micro';
  if (size <= 36) return 'caption';
  if (size < 48) return 'headline';
  return 'title2';
}

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  initials: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
