/**
 * A lab's logo, with initials behind it.
 *
 * Renders the real mark where `vendorLogoCandidates` has one and the letter
 * initials everywhere else — and *underneath* the image while it loads or if
 * every candidate fails, so a row never shows an empty tile (or a flash of
 * the tile ground) before the mark arrives.
 *
 * The tile is a dark muted ground (`surfaceElevated` with a `borderStrong`
 * outline) at every size: the old pure-white tile read as a rendering bug
 * against the near-black surfaces in dark theme (design-system#15). The
 * initials behind the image are this component's own, scaled by `size`
 * (capped), because the shared `Avatar` is fixed-size type.
 *
 * Lives beside `ManagementGate` rather than in `components/ui` because it
 * knows where OpenRouter keeps its icons; the design system does not.
 */

import { Image } from 'expo-image';
import { useState } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { useProviderIcons } from '../hooks/queries';
import {
  LOGO_REQUEST_HEADERS,
  vendorLogoCandidates,
  type ProviderIconMap,
} from '../lib/catalog/vendorLogos';
import { useReduceMotion, useTheme } from '../theme/ThemeProvider';
import { Text } from './ui/Text';

/** Browsers set their own agent and refuse a script's; native needs ours. */
const REQUEST_HEADERS = Platform.OS === 'web' ? undefined : LOGO_REQUEST_HEADERS;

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

function VendorLogoWithIcons({
  vendor,
  kind = 'author',
  size = 36,
  style,
  icons,
}: ResolvedVendorLogoProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  // Index into the candidate list; advanced on each load failure. Keyed by
  // vendor so a recycled list row starts over for its new lab.
  const [failures, setFailures] = useState<{ vendor: string; count: number }>({
    vendor,
    count: 0,
  });
  const failed = failures.vendor === vendor ? failures.count : 0;
  const uri = vendorLogoCandidates(vendor, icons, kind)[failed];
  // The candidate that finished loading, if any. Initials stay up while the
  // current candidate is loading (or after it failed and the next is tried)
  // and come down once a mark is actually on screen — behind a loaded
  // transparent mark they would otherwise ghost through around the glyphs.
  const [loadedUri, setLoadedUri] = useState<string | null>(null);
  const showInitials = uri === undefined || loadedUri !== uri;

  // The mark is inset by a sixth of the tile on each side, which is roughly
  // where a favicon's own padding puts it and keeps a square logo from
  // touching the rounded corners.
  const inset = Math.round(size / 6);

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
      importantForAccessibility="no"
    >
      {/* Initials absolutely behind the image: they are what a loading or
          failed tile shows, so there is no empty-tile beat and no ground
          flash while the mark decodes. */}
      {showInitials ? (
        <View style={[styles.initials, { borderRadius: size / 3 }]}>
          <Text variant={initialVariantForSize(size)} tone="secondary" numberOfLines={1}>
            {initialsFor(vendor)}
          </Text>
        </View>
      ) : null}
      {uri ? (
        <Image
          source={{ uri, headers: REQUEST_HEADERS }}
          style={{ width: size - inset * 2, height: size - inset * 2 }}
          contentFit="contain"
          cachePolicy="memory-disk"
          // A short crossfade from the initials, unless Reduce Motion asks
          // for no movement at all (design-system#15).
          transition={reduceMotion ? 0 : 120}
          // Cell-reuse identity: without it a recycled list tile can briefly
          // show the previous vendor's mark (performance#8).
          recyclingKey={uri}
          onLoad={() => setLoadedUri(uri)}
          onError={() => setFailures({ vendor, count: failed + 1 })}
        />
      ) : null}
    </View>
  );
}

/** Two-letter monogram for a vendor slug/name, mirroring `Avatar`'s split. */
function initialsFor(label: string): string {
  const initials = label
    .split(/[\s/:.-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
  return initials || '?';
}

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
