/**
 * Toolchain smoke test: pins that RNTL 14's async `render`, expo-router's
 * `renderRouter`, and unmocked react-native-svg all work on this stack.
 * If this fails, the problem is the toolchain, not the app.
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
  // `renderRouter`'s declared helpers (`getPathname`…) are absent at
  // runtime; assert on what the route actually renders.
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
