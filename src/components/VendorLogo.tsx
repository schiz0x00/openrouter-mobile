/**
 * A lab's logo, with initials behind it.
 *
 * Renders the real mark where `vendorLogoCandidates` has one and the letter
 * `Avatar` everywhere else — and *underneath* the image while it loads or if
 * every candidate fails, so a row never shows an empty tile. The tile is white
 * in both themes on purpose: most of the hosted marks (OpenAI, Anthropic,
 * Inception) are black on transparent and vanish on the dark ground, and a
 * favicon is drawn for a browser tab, which is to say for a light tile.
 *
 * Lives beside `ManagementGate` rather than in `components/ui` because it
 * knows where OpenRouter keeps its icons; the design system does not.
 */

import { Image } from 'expo-image';
import { useState } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { useProviderIcons } from '../hooks/queries';
import { LOGO_REQUEST_HEADERS, vendorLogoCandidates } from '../lib/catalog/vendorLogos';
import { useTheme } from '../theme/ThemeProvider';
import { Avatar } from './ui';

/** The tile ground. Fixed, not themed — see the note above. */
const TILE = '#FFFFFF';

/** Browsers set their own agent and refuse a script's; native needs ours. */
const REQUEST_HEADERS = Platform.OS === 'web' ? undefined : LOGO_REQUEST_HEADERS;

export function VendorLogo({
  vendor,
  kind = 'author',
  size = 36,
  style,
}: {
  /** Author slug (`aion-labs`), provider name (`AionLabs`) or either with `~`. */
  vendor: string;
  /** `author` for a model's lab, `provider` for an endpoint's host. */
  kind?: 'author' | 'provider';
  size?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const icons = useProviderIcons();
  // Index into the candidate list; advanced on each load failure. Keyed by
  // vendor so a recycled list row starts over for its new lab.
  const [failures, setFailures] = useState<{ vendor: string; count: number }>({
    vendor,
    count: 0,
  });
  const failed = failures.vendor === vendor ? failures.count : 0;
  const uri = vendorLogoCandidates(vendor, icons, kind)[failed];

  if (!uri) return <Avatar label={vendor} size={size} style={style} />;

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
          backgroundColor: TILE,
          borderWidth: theme.hairline,
          borderColor: theme.colors.border,
        },
        style,
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Image
        source={{ uri, headers: REQUEST_HEADERS }}
        style={{ width: size - inset * 2, height: size - inset * 2 }}
        contentFit="contain"
        cachePolicy="memory-disk"
        transition={0}
        onError={() => setFailures({ vendor, count: failed + 1 })}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
});
