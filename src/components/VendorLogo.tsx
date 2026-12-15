/**
 * A lab's logo with initials behind it. The mark renders on a fixed white
 * plate (most marks are black-on-transparent, drawn for white) inside a
 * themed tile; initials show underneath while loading or if every candidate
 * fails, so a row never shows an empty tile.
 */

import { Image } from 'expo-image';
import { memo, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { useProviderIconsWithMeta } from '../hooks/queries';
import { useIsOnline, useTabFocused } from '../hooks/useTabWarm';
import {
  LOADED_URIS,
  LOGO_REQUEST_HEADERS,
  evictLoaded,
  initialsForVendor,
  loadedEpoch,
  markLoaded,
  vendorLogoCandidates,
  type ProviderIconMap,
} from '../lib/catalog/vendorLogos';
import { useReduceMotion, useTheme } from '../theme/ThemeProvider';
import { Text } from './ui/Text';

// Browsers set their own agent and refuse a script's; native needs ours.
const REQUEST_HEADERS = Platform.OS === 'web' ? undefined : LOGO_REQUEST_HEADERS;

// Fixed light ground behind the glyph, and the ink for initials on it —
// deliberately not theme tokens, since the plate is white in both themes.
const PLATE_COLOR = '#FFFFFF';
const PLATE_INK = '#09090B';

export interface VendorLogoProps {
  /** Author slug (`aion-labs`), provider name (`AionLabs`) or either with `~`. */
  vendor: string;
  /** `author` for a model's lab, `provider` for an endpoint's host. */
  kind?: 'author' | 'provider';
  size?: number;
  style?: StyleProp<ViewStyle>;
  /**
   * Hoisted provider-icon map. When provided this logo never subscribes to
   * the provider-icons query itself (one map build per list, not per logo).
   * When omitted, the subscribing fallback serves non-list uses.
   */
  icons?: ProviderIconMap;
  /** Crossfade ms for the mark (0 in list rows). Defaults to 120. */
  transitionMs?: number;
  /**
   * Hoisted tab-focus / online signals. When BOTH are supplied this logo
   * subscribes to neither signal itself; passing one still subscribes for
   * the other.
   */
  focused?: boolean;
  online?: boolean;
  /**
   * Stamp for "the provider-icons read succeeded again" (its
   * `dataUpdatedAt`). Folded into the failed-URI key so a successful refetch
   * returning the same URLs re-enables them after a transient failure.
   */
  retryKey?: string | number;
}

export function VendorLogo(props: VendorLogoProps) {
  // Component choice by prop (not conditional hooks) keeps the "never
  // subscribe when `icons` is provided" contract structural.
  if (props.icons !== undefined) {
    return <VendorLogoWithIcons icons={props.icons} {...props} />;
  }
  return <VendorLogoSubscribed {...props} />;
}

type ResolvedVendorLogoProps = VendorLogoProps & { icons: ProviderIconMap };

function VendorLogoSubscribed(props: Omit<VendorLogoProps, 'icons'>) {
  // One subscription carries both the map and its success stamp; the stamp
  // wins over any caller-supplied `retryKey` on this path.
  const { icons, dataUpdatedAt: iconsUpdatedAt } = useProviderIconsWithMeta();
  return <VendorLogoWithIcons {...props} icons={icons} retryKey={iconsUpdatedAt} />;
}

// Subscription-free when the caller hoisted both signals; otherwise the
// signalling wrapper reads the hooks once and honours a single hoisted prop.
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

// The loaded-cache epoch each core props object was last evaluated at. The
// memo comparator is the only reader; the body stamps its own props, so a
// cache clear between parent renders forces exactly one re-render.
const corePropsEpoch = new WeakMap<object, number>();

// Shallow prop equality PLUS the loaded-cache epoch: a plain memo would bail
// on identical props after a cache clear and keep the stale loaded latch.
function vendorLogoCorePropsEqual(prev: CoreVendorLogoProps, next: CoreVendorLogoProps): boolean {
  const prevEpoch = corePropsEpoch.get(prev);
  if (prevEpoch !== undefined && prevEpoch !== loadedEpoch()) return false;
  const prevRecord = prev as Record<string, unknown>;
  const nextRecord = next as Record<string, unknown>;
  const prevKeys = Object.keys(prevRecord);
  if (prevKeys.length !== Object.keys(nextRecord).length) return false;
  for (const key of prevKeys) {
    if (!Object.prototype.hasOwnProperty.call(nextRecord, key)) return false;
    if (!Object.is(prevRecord[key], nextRecord[key])) return false;
  }
  corePropsEpoch.set(next, loadedEpoch());
  return true;
}

const VendorLogoCore = memo(function VendorLogoCore(props: CoreVendorLogoProps) {
  const {
    vendor,
    kind = 'author',
    size = 36,
    style,
    icons,
    transitionMs,
    focused,
    online,
    retryKey,
  } = props;
  corePropsEpoch.set(props, loadedEpoch());
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const candidates = vendorLogoCandidates(vendor, icons, kind);
  // Failed/loaded memory is keyed by the candidate list plus the cache epoch
  // and the retry stamp, so a refreshed map, a cache clear, or a successful
  // refetch re-enables loading for the same vendor.
  const candidateKey = `${loadedEpoch()}:${kind}:${vendor}:${candidates.join('|')}:${retryKey ?? ''}`;
  const [failedState, setFailedState] = useState<{ key: string; uris: ReadonlySet<string> }>({
    key: candidateKey,
    uris: new Set(),
  });
  const failedUris = failedState.key === candidateKey ? failedState.uris : EMPTY_SET;
  const uri = candidates.find((c) => !failedUris.has(c));
  // Keyed by candidate like `failedState`: a bare loaded URI would survive a
  // recycled cell changing vendor and could leave a blank plate if evicted.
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
  // Once a mark has decoded it stays latched; blurring must not unmount it.
  const markLoadedOnce = uri !== undefined && (loadedUri === uri || LOADED_URIS.has(uri));

  // The mark is inset by a sixth of the tile on each side; the white plate
  // is exactly the glyph box.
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
          // Light theme: `surfaceElevated` is white-on-white over a white
          // card, so the tile ground is `surfaceSunken` there.
          backgroundColor:
            theme.name === 'light' ? theme.colors.surfaceSunken : theme.colors.surfaceElevated,
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
        },
        style,
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      // RNW ignores the native hiding props, so mirror with `aria-hidden`.
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      <View
        style={{
          position: 'absolute',
          top: inset,
          left: inset,
          width: plateSize,
          height: plateSize,
          // Concentric with the tile: radius (`size / 3`) minus inset (`size / 6`).
          borderRadius: size / 6,
          backgroundColor: PLATE_COLOR,
        }}
      />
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
          accessible={false}
          alt=""
          style={{
            width: size - inset * 2,
            height: size - inset * 2,
            borderRadius: size / 6,
          }}
          contentFit="contain"
          // Memory-only on web: the disk tier there is the browser HTTP
          // cache, which the wipe cannot clear. Native keeps the disk tier.
          cachePolicy={Platform.OS === 'web' ? 'memory' : 'memory-disk'}
          transition={reduceMotion ? 0 : (transitionMs ?? 120)}
          recyclingKey={uri}
          onLoad={() => {
            markLoaded(uri);
            setLoadedState({ key: candidateKey, uri });
          }}
          onError={() => {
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
}, vendorLogoCorePropsEqual);

const EMPTY_SET: ReadonlySet<string> = new Set();

// Monogram type step for a tile size, capped at `title2` so two initials fit.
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
