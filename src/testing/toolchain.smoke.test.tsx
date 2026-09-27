/**
 * Toolchain smoke test.
 *
 * This is not application behaviour — it asserts that the pieces the rest of
 * the suite and the app depend on actually work together on this stack:
 *
 *   - @testing-library/react-native 14 on React 19 / RN 0.86. Its `render` is
 *     asynchronous here, which is the v14 breaking change; a suite written
 *     against v13 style would silently not await renders.
 *   - expo-router 57's `renderRouter`, which is how every navigation test in
 *     this project mounts a route tree.
 *   - react-native-svg, used by every chart, renders without a native module
 *     mock in place.
 *
 * If this file fails, the problem is the toolchain, not the app.
 */

import { render, screen } from '@testing-library/react-native';
import { renderRouter, screen as routerScreen } from 'expo-router/testing-library';
import { Text, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';

test('react-native-testing-library 14 renders asynchronously', async () => {
  const result = await render(
    <View>
      <Text>hello</Text>
    </View>
  );
  expect(result.getByText('hello')).toBeTruthy();
  expect(screen.getByText('hello')).toBeTruthy();
});

test('expo-router renderRouter mounts the deep route of a route tree', async () => {
  // NOTE: expo-router 57's `renderRouter` return type declares `getPathname()`
  // and friends, but at runtime it returns the plain RNTL render result and
  // those helpers are absent. Assert on what the route actually renders.
  const Index = () => <Text>index-route</Text>;
  const Deep = () => <Text>deep-route</Text>;

  await renderRouter({ index: Index, 'directory/a': Deep }, { initialUrl: '/directory/a' });

  expect(routerScreen.getByText('deep-route')).toBeTruthy();
  expect(routerScreen.queryByText('index-route')).toBeNull();
});

test('react-native-svg renders without a native mock', async () => {
  const result = await render(
    <Svg width={20} height={20}>
      <Circle cx={10} cy={10} r={8} fill="#C8FF00" />
    </Svg>
  );
  expect(result.toJSON()).toBeTruthy();
});
