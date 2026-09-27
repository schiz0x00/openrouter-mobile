/**
 * Sparkline — a chart with everything removed except the shape.
 *
 * No axes, no labels, no gridlines, no interaction. It exists to answer one
 * question at a glance in a list row: "is this going up?". Everything that
 * would not serve that question is deliberately absent.
 *
 * It is a sibling of the data rather than a replacement for it: a sparkline
 * is decorative, so it is hidden from assistive technology and the row's
 * value carries the accessible number.
 */

import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';

import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { linearPath } from './geometry';

const AnimatedView = Animated.createAnimatedComponent(View);

export interface SparklineProps {
  values: readonly number[];
  width?: number;
  height?: number;
  color?: string;
  /** Fills the area under the line at low opacity. */
  filled?: boolean;
  strokeWidth?: number;
}

export function Sparkline({
  values,
  width = 72,
  height = 24,
  color,
  filled = false,
  strokeWidth = 1.5,
}: SparklineProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const stroke = color ?? theme.colors.accent;

  const geometry = useMemo(() => {
    if (values.length < 2) return null;

    const max = values.reduce((m, v) => (v > m ? v : m), 0);
    const min = values.reduce((m, v) => (v < m ? v : m), 0);
    // A flat series must not divide by zero; give it a mid-line so it reads as
    // flat rather than exploding off the top of the box.
    const span = max - min || Math.max(max, 1);

    const pad = strokeWidth;
    const innerHeight = Math.max(1, height - pad * 2);
    const innerWidth = Math.max(1, width - pad * 2);

    const points = values.map((v, i) => ({
      x: pad + (i / (values.length - 1)) * innerWidth,
      // Inset by a pixel so the stroke's half-width is not clipped.
      y: pad + (1 - (v - min) / span) * innerHeight,
    }));

    const line = linearPath(points);
    const baseline = height;
    const area = `${line} L ${pad + innerWidth} ${baseline} L ${pad} ${baseline} Z`;

    return { line, area };
  }, [values, width, height, strokeWidth]);

  const progress = useSharedValue(reduceMotion ? 1 : 0);
  React.useEffect(() => {
    progress.value = reduceMotion
      ? 1
      : withTiming(1, { duration: 460, easing: Easing.out(Easing.cubic) });
  }, [progress, reduceMotion, values.length]);

  const reveal = useAnimatedStyle(() => ({ width: `${progress.value * 100}%` }));

  if (!geometry) {
    // Reserve the box so a list does not reflow as rows finish loading.
    return (
      <View
        style={{ width, height }}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      />
    );
  }

  return (
    <View
      style={{ width, height, overflow: 'hidden' }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <AnimatedView style={[StyleSheet.absoluteFill, reveal]}>
        <Svg width={width} height={height}>
          {filled ? <Path d={geometry.area} fill={stroke} fillOpacity={0.14} /> : null}
          <Path
            d={geometry.line}
            stroke={stroke}
            strokeWidth={strokeWidth}
            fill="none"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </Svg>
      </AnimatedView>
    </View>
  );
}
