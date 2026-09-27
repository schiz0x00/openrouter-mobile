# The Expo / React Native ecosystem, September 2026 (SDK 57)

**Research date:** 2026-09-28
**Scope:** `expo-router` (incl. `unstable-native-tabs`), `expo-glass-effect`, `expo-blur`, `expo-symbols`, `@expo/ui`, `expo-secure-store`, the SDK 57 Jest/testing stack, `react-native-svg` on the New Architecture, static web export, native date pickers / pull-to-refresh / chart accessibility, and font + tabular-numeral strategy.
**Build under research:** `/home/makan/projects/personal/openrouter` (Expo SDK 57, RN 0.86.3, React 19.2.3, `expo-router ~57.0.23`).

**Method note.** `WebFetch` was unavailable (returns `402 Insufficient credits`) and `WebSearch` was unavailable (`Firecrawl API key not found`). Everything below was obtained with `curl` against `https://docs.expo.dev/**/*.md` (the docs site serves raw Markdown when you append `.md`), `https://reactnative.dev/docs/0.86/*`, the npm registry, and — most importantly — the **actual installed `.d.ts` and `package.json` files in `node_modules/`**, which are ground truth for the exact pinned versions. Several claims were verified by **running Jest** against the real project (marked `VERIFIED-LIVE`).

Confidence tags: `official-docs` = docs.expo.dev / reactnative.dev page; `installed-types` = read from the vendored `.d.ts` in `node_modules`; `VERIFIED-LIVE` = executed; `unverified` = could not confirm.

> ⚠️ **This repo was being modified concurrently during the research.** `node_modules/` was reinstalled mid-session and flipped from pnpm `nodeLinker: "isolated"` to `"hoisted"`. Findings that depend on the linker are called out explicitly in §8.4.

---

## 0. Executive summary — the 12 things that matter

1. **`expo-router/native-tabs` does not exist in SDK 57.** The stable import path is `expo-router/native-tabs` from **SDK 58**; SDK 54–57 must use **`expo-router/unstable-native-tabs`**. Verified: `node_modules/expo-router/` has `unstable-native-tabs.js`, and there is no `native-tabs.js`. (confidence: installed-types + official-docs)
2. **Native tabs are shippable on SDK 57** — they run in Expo Go, need the New Architecture (which SDK 55+ mandates anyway), and are stable enough for a 5-tab app. The hard Android limits are: **max 5 tabs**, **no FlatList scroll-edge detection / minimize-on-scroll**, and **iOS 26 ignores `backgroundColor` / `blurEffect` / `shadowColor` entirely**. (confidence: official-docs)
3. **`expo-glass-effect` is Apple-only and its non-iOS build is literally `<View {...props} />`.** `expo-module.config.json` says `"platforms": ["apple"]`; `build/GlassView.js` is `return <View {...props} />`; `isLiquidGlassAvailable()` returns `false` on Android/web. There is **no `cornerRadius` prop** — corner radius is `style.borderRadius`. (confidence: installed-types, read from source)
4. **`expo-blur` gained real Android blur in SDK 55**, but it is opt-in and mandatory to wire up: you must wrap content in `<BlurTargetView>` and pass its ref as `blurTarget`, and set `blurMethod="dimezisBlurView"`. Default `blurMethod` is `'none'` (a translucent view). **Yes, Android needs a fallback colour** — with `blurMethod: 'none'` you get a semi-transparent view, not a blur. (confidence: official-docs)
5. **`expo-symbols` is NOT iOS-only in SDK 57.** It is `Android, iOS, tvOS, Web`, and on Android/web it renders **Material Symbols**. The `md`/`android` name is validated at compile time by the `AndroidSymbol` union (4,055 names). A bare string is treated as an SF Symbol and renders **nothing** on Android/web without a `fallback`. (confidence: official-docs + installed-types)
6. **All the SF Symbol names you need exist, with one trap: `gear.fill` does not exist** (use `gearshape` / `gearshape.fill`). Every other name in the table in §5.2 was grep-verified against `sf-symbols-typescript@2.2.0`. (confidence: installed-types)
7. **`@expo/ui@57.0.20` ships native SwiftUI / Jetpack Compose components — including a real `Chart` (Swift Charts), a `Gauge`, a `DatePicker`, and a `DateTimePicker`.** It arrives as a transitive dependency of `expo-router` and is importable today. This is the single biggest ecosystem find for this app's "chart bar" tab and for date-range filtering. **It is not documented on docs.expo.dev** (no `/versions/latest/sdk/expo-ui` page exists) — everything here is read from the installed `.d.ts`. (confidence: installed-types)
8. **Your Jest config is currently broken-by-linker, and the `expo-router/testing-library` navigation API is broken against RNTL 14.** `@testing-library/react-native@14` made `render()` **async** (returns a Promise) and removed `renderAsync`. `expo-router@57.0.23`'s `renderRouter` assumes a *synchronous* `render`, so `expect(screen).toHavePathname(...)` and the whole `testRouter` helper throw `screen.getPathname is not a function`. There is a verified working recipe in §8.3. (confidence: VERIFIED-LIVE)
9. **`react-test-renderer` is genuinely dead** (React 19 removed it). The community fork **`test-renderer@1.3.0`** replaces it and is a **required peer of `@testing-library/react-native@14`**. Your install is correct. (confidence: official-docs + npm registry)
10. **`expo-secure-store` in SDK 57 has no new options** and, critically, **has no `getAllKeysAsync`**. The mock in `jest.setup.ts` invents it. Value-size limit: "some iOS releases refused values above roughly **2048 bytes**; Expo does not enforce a limit" — you must handle native rejections. Android auto-backup excludes `SecureStore` by default (`configureAndroidBackup: true` is already correct in your `app.json`). (confidence: installed-types + official-docs)
11. **Variable fonts are NOT supported on native in SDK 57.** Docs: *"Android and iOS support variable fonts in SDK 58 and later. On earlier versions, use static font files."* And `fontVariationSettings` requires **RN 0.88 / SDK 58** — you are on 0.86.3. Ship static OTF/TTF cuts. (confidence: official-docs)
12. **Tabular numerals: `fontVariant: ['tabular-nums']` DOES work on Android in RN 0.86** (it maps to the OpenType `'tnum'` feature via `Paint.setFontFeatureSettings`), even though the TS type files it under `TextStyleIOS` and the RN docs carry no platform badge. No custom font is required for the system font. (confidence: installed-types, read from `ReactTypefaceUtils.kt`)

### Package block — ADD / CHANGE

```jsonc
// devDependencies — jest-expo 57 declares a REQUIRED peer that is not declared here.
// Without it pnpm only resolves it via auto-install-peers; declare it so the tree is
// reproducible and `pnpm install --frozen-lockfile` is deterministic.
"@react-native/jest-preset": "0.86.3"   // ADD — required peer of jest-expo@57.0.5

// dependencies — only if you adopt native charts / the new picker. @expo/ui is already
// installed transitively via expo-router, but under pnpm's isolated linker you MUST
// declare it to import it from app code.
"@expo/ui": "~57.0.20"                  // ADD (optional; native Chart/Gauge/DatePicker)

// devDependencies — align to what SDK 57 actually tests against
"jest": "~29.7.0",                      // CHANGE from ^30.5.2  (expo install --check says ~29.7.0)
"@types/jest": "^29.5.14",              // CHANGE from ^30.0.0  (expo install --check says 29.5.14)

// dependencies — align to the SDK 57 tested matrix
"react-native-svg": "15.15.4",          // CHANGE from 15.15.5  (bundledNativeModules.json for sdk-57)
"@react-native-async-storage/async-storage": "2.2.0"  // CHANGE from 3.1.1 — 3.x is a major ahead
                                                           // of the SDK 57 matrix and untested
```

`npx expo install --check` (VERIFIED-LIVE, 2026-09-28) output:

```
@react-native-async-storage/async-storage@3.1.1 - expected version: 2.2.0
react-native-svg@15.15.5 - expected version: 15.15.4
@types/jest@30.0.0 - expected version: 29.5.14
jest@30.5.2 - expected version: ~29.7.0
```

Peer-conflict risk assessment: **none of these four is a peer conflict.** `react-native-svg@15.15.4` peers on `react: "*"`, `react-native: "*"`. `async-storage@2.2.0` peers on `react-native: ">=0.65 <1.0"` — satisfied by 0.86.3. `jest@29.7` is what `jest-expo@57.0.5` and `@testing-library/react-native@14.0.1` (`jest: ">=29.0.0"`) are tested against; Jest 30 currently *runs* (verified) but is off-matrix.

---

## 1. `expo-router/unstable-native-tabs` — SDK 57 API surface

**Import path (SDK 57):** `import { NativeTabs } from 'expo-router/unstable-native-tabs';`
`node_modules/expo-router/unstable-native-tabs.js` is literally `module.exports = require('./build/native-tabs')`.
Source: <https://docs.expo.dev/router/advanced/native-tabs> — *"The examples use `expo-router/native-tabs`, available in SDK 58 and later. In SDK 54 through 57, use `expo-router/unstable-native-tabs` instead."*
API reference: <https://docs.expo.dev/versions/latest/sdk/router/native-tabs> — platforms `Android, iOS, tvOS, Web, Included in Expo Go`.

### 1.1 Compound component API (SDK 55+)

```tsx
<NativeTabs>
  <NativeTabs.Trigger name="index">
    <NativeTabs.Trigger.Icon sf="house.fill" md="home" />
    <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
    <NativeTabs.Trigger.Badge>9+</NativeTabs.Trigger.Badge>
  </NativeTabs.Trigger>
</NativeTabs>
```

Statics on `NativeTabs` (from `build/native-tabs/NativeTabs.d.ts`):

| Static | Type |
| --- | --- |
| `NativeTabs.Trigger` | `((props: NativeTabTriggerProps) => null)` |
| `NativeTabs.Trigger.Label` | `React.FC<NativeTabsTriggerLabelProps>` |
| `NativeTabs.Trigger.Icon` | `React.FC<NativeTabsTriggerIconProps>` |
| `NativeTabs.Trigger.Badge` | `React.FC<NativeTabsTriggerBadgeProps>` |
| `NativeTabs.Trigger.VectorIcon` | `typeof VectorIcon` |
| `NativeTabs.BottomAccessory` | `React.FC<{children}>` & `{ usePlacement(): 'regular' \| 'inline' }` (iOS 26+) |

### 1.2 `NativeTabs` props (exact, from `build/native-tabs/types.d.ts`)

`NativeTabsProps extends PropsWithChildren` — every prop is a **bar**-level prop; per-tab overrides live on `NativeTabs.Trigger`.

| Prop | Type | Platform |
| --- | --- | --- |
| `labelStyle` | `StyleProp<NativeTabsLabelStyle> \| { default?; selected? }` | all — `NativeTabsLabelStyle = Pick<TextStyle, 'fontFamily' \| 'fontSize' \| 'fontStyle' \| 'fontWeight' \| 'color'>` |
| `iconColor` | `ColorValue \| { default?: ColorValue; selected?: ColorValue }` | all |
| `tintColor` | `ColorValue` | all |
| `backgroundColor` | `ColorValue` | all — **ignored on iOS 26+** |
| `badgeBackgroundColor` | `ColorValue` | all |
| `hidden` | `boolean` (default `false`) | all |
| `minimizeBehavior` | `'automatic' \| 'never' \| 'onScrollDown' \| 'onScrollUp'` (default `automatic`) | **iOS 26+** |
| `blurEffect` | `NativeTabsBlurEffect` (21 values, below) | iOS — **ignored on iOS 26+** |
| `shadowColor` | `ColorValue` | iOS — **ignored on iOS 26+** |
| `titlePositionAdjustment` | `{ horizontal?: number; vertical?: number }` | iOS |
| `disableTransparentOnScrollEdge` | `boolean` | iOS |
| `sidebarAdaptable` | `boolean` | iOS 18+ (iPadOS/macOS) |
| `disableIndicator` | `boolean` | Android |
| `backBehavior` | `'none' \| 'initialRoute' \| 'history'` | Android |
| `labelVisibilityMode` | `'auto' \| 'selected' \| 'labeled' \| 'unlabeled'` | Android |
| `rippleColor` | `ColorValue` | Android |
| `indicatorColor` | `ColorValue` | Android + **web** |
| `badgeTextColor` | `ColorValue` | Android + web |
| `tabBarRespectsIMEInsets` | `boolean` (default `false`) | Android 11+ (API 30+); needs `android.softwareKeyboardLayoutMode: "resize"` (the Expo default) |
| `screenListeners` | `ScreenListeners<TabNavigationState, NativeTabNavigationEventMap>` — events: `tabPress`, `focus`, `blur` | all |
| `unstable_screenErrorBoundary` | `React.ComponentType<ErrorBoundaryProps>` | all |
| `unstable_nativeProps` | `Partial<TabsHostProps>` from `react-native-screens` | Android, iOS |

**You asked about `backgroundColor`, `indicatorColor`, `labelStyle`, `minimizeBehavior`, `blurEffect` — all five exist.** `indicatorColor` is Android+web only; `minimizeBehavior` is iOS 26+ only; `blurEffect` is iOS-only and dead on iOS 26+.

`NativeTabsBlurEffect` exact union (`SUPPORTED_BLUR_EFFECTS`, verbatim):
```
"none" | "systemDefault" | "extraLight" | "light" | "dark" | "regular" | "prominent"
| "systemUltraThinMaterial" | "systemThinMaterial" | "systemMaterial" | "systemThickMaterial"
| "systemChromeMaterial" | "systemUltraThinMaterialLight" | "systemThinMaterialLight"
| "systemMaterialLight" | "systemThickMaterialLight" | "systemChromeMaterialLight"
| "systemUltraThinMaterialDark" | "systemThinMaterialDark" | "systemMaterialDark"
| "systemThickMaterialDark" | "systemChromeMaterialDark"
```

### 1.3 `NativeTabs.Trigger` props (exact)

`name?` (required in a layout, no-op inside a route) · `hidden?` · `disabled?` (SDK 56+; suppresses the *native tap* only — `router.push()` still navigates) · `disablePopToTop?` · `disableScrollToTop?` · `testID?` (iOS = a11y identifier read by XCUITest/Maestro; Android = view tag read by Espresso/Detox — **use `accessibilityLabel` for Maestro/Appium on Android**) · `accessibilityLabel?` (Android needs API 26+) · `role?` (`'bookmarks' | 'contacts' | 'downloads' | 'favorites' | 'featured' | 'history' | 'more' | 'mostRecent' | 'mostViewed' | 'recents' | 'search' | 'topRated'`, iOS) · `disableAutomaticContentInsets?` · `contentStyle?` (restricted `Pick<ViewStyle, 'backgroundColor' | padding\* | align* | justifyContent | flexDirection | gap | experimental_backgroundImage>`) · `disableTransparentOnScrollEdge?` · `rippleColor?` · `indicatorColor?` · `disableIndicator?` · `labelVisibilityMode?` · `listeners?` · `unstable_nativeProps?`.

### 1.4 `NativeTabs.Trigger.Icon` — accepted combinations

From `build/native-tabs/common/elements.d.ts` (`NativeTabsTriggerIconProps` is `{ selectedColor?: ColorValue } &` one of these unions):

- `sf` + `drawable` → iOS `sf`, Android `drawable`
- `sf` + `md` → iOS `sf`, Android Material Symbol
- `sf` + `src` → iOS `sf`, Android `src`
- `xcasset` + `drawable` / `xcasset` + `md` / `xcasset` + `src`
- `md` + `src` → Android prefers `md`
- `drawable` + `src`
- `src` only

**Priority on iOS: `sf` > `xcasset` > `src`. Priority on Android: `drawable` > `md` > `src`.**

Each prop accepts a string **or** `{ default?, selected }` for the unselected/selected states. `selected` is **required** in the object form (`{ default?: X; selected: X }`).
`renderingMode?: 'template' | 'original'` — iOS only; default is `template` when a tab-bar icon colour is set, otherwise `original`.

### 1.5 Is it stable enough to ship?

Yes, with these caveats — all from the official "Known limitations" section:

| Limitation | Impact on this app |
| --- | --- |
| **Max 5 tabs on Android** (Material Tabs constraint) | Hard. Budget your 5: Home, Usage, Keys, Activity, Settings — Models and Credits go inside a stack on one of those tabs. |
| **No dynamic add/remove of tabs at runtime** | Define all triggers statically in `src/app/(tabs)/_layout.tsx`. Toggling `hidden` remounts the navigator and loses state. |
| **All tab screens render eagerly** on navigator mount | Your data-heavy Usage/Activity tabs will all mount at once. Gate with `useIsFocused` or `useFocusEffect` + a one-shot flag (see §11.4). |
| **FlatList: no scroll-to-top, no minimize-on-scroll, unreliable scroll-edge detection** | If you use `@shopify/flash-list` or `FlatList`, set `disableTransparentOnScrollEdge`. |
| **iOS 26 ignores `backgroundColor`, `blurEffect`, `shadowColor`, `disableTransparentOnScrollEdge`** | Do not design the bar colour around it. The system draws Liquid Glass from the content behind it. **Your app is dark-first (`#03080A` splash/background) — that is exactly the right posture.** |
| **White background flash on tab switch, iOS 26** | Wrap the layout in `<ThemeProvider value={DarkTheme}>` from `expo-router` (exported since SDK 56). **Do this.** |
| **No nested native tabs** | Nest a JS `Tabs` or a `Stack` inside instead. |
| **Tab bar height cannot be measured** | Don't try to read it; use `useBottomTabBarHeight` patterns or let safe areas handle it. |
| **default/selected icons must share a rendering mode on iOS** (dev warning) | Set `iconColor={{ default, selected }}` on `NativeTabs` so both states render as `template`. **SF Symbols are exempt** — and you're using SF Symbols. |

Safe areas: Android content is auto-wrapped in a `SafeAreaView` with the **bottom** inset only; iOS gives the first `ScrollView` automatic content inset adjustment. To opt out, set `disableAutomaticContentInsets` and use `SafeAreaView` from `react-native-screens/experimental`.

**New Architecture?** Yes, and this is not optional for you: `react-native-screens@4.25+` **"no longer supports the legacy architecture"** (<https://github.com/software-mansion/react-native-screens> README, Fabric/Paper support table), and **"SDK 55 and later run entirely on the New Architecture. The New Architecture is always enabled and cannot be disabled."** (<https://docs.expo.dev/workflow/new-architecture>). Your `"newArchEnabled": true` in `app.json` is a **no-op on SDK 57** — harmless, but dead config you can delete.

### 1.6 Web behaviour

> *"Native tabs render platform-specific tab bars on Android and iOS, but there is no standard system tab bar on web. On web, native tabs fall back to a basic implementation, loosely based on iPad design."* — <https://docs.expo.dev/router/advanced/native-tabs>

The supported pattern is a `_layout.web.tsx` (or `components/app-tabs.web.tsx`) using headless tabs from `expo-router/ui`:

```tsx
import { Tabs, TabList, TabTrigger, TabSlot } from 'expo-router/ui';

export default function WebLayout() {
  return (
    <Tabs>
      <TabSlot />
      <TabList style={{ flexDirection: 'row', gap: 16, padding: 16 }}>
        <TabTrigger name="index" href="/">Home</TabTrigger>
        <TabTrigger name="usage" href="/usage">Usage</TabTrigger>
      </TabList>
    </Tabs>
  );
}
```

`expo-router/ui` exports (from `build/ui/index.d.ts`): `Tabs`, `useTabsWithChildren`, `useTabsWithTriggers`, `TabList`, `isTabList`, `TabSlot`, `TabTrigger`, `isTabTrigger`, `useTabTrigger`, plus the `TabContext` types. `TabList`/`Tabs`/`TabTrigger` all accept `asChild` to drop the extra `<View>`. `TabTriggerProps = PressableProps & { name: string; href?: Href; asChild?: boolean; resetOnFocus?: boolean }`.

Full custom-tabs guide: <https://docs.expo.dev/router/advanced/custom-tabs>.

---

## 2. `expo-router` Stack / Tabs / Drawer / hooks in SDK 57

### 2.1 `Stack` statics (from `build/layouts/StackClient.d.ts`)

```
Stack.Screen           → { Title, BackButton }
Stack.Protected        → FunctionComponent<ProtectedProps>
Stack.Header           → StackHeaderComponent
Stack.SearchBar        → StackSearchBar
Stack.Title            → StackTitle
Stack.Toolbar          → { Button, Menu, MenuAction, SearchBarSlot, Spacer, View, Label, Icon, Badge }
+ navigator prop: unstable_screenErrorBoundary
```

**`Stack.Group` DOES NOT EXIST in expo-router 57.0.23.** Verified by grepping `build/layouts/*.js` and `*.d.ts` for `Group` — zero hits. It was removed; use route groups `(group)` in the file system instead.

`Stack.Protected` in 57.0.23:
```ts
type ProtectedProps = { guard: boolean; children?: ReactNode };
```
**No `redirectTo` prop** — that is SDK 58+ (<https://docs.expo.dev/router/advanced/protected>: *"Available in **SDK 58 and later**"*). In 57, a denied route falls back to the anchor route or the first available screen.

Error boundary precedence (official): screen `ErrorBoundary` export → navigator `unstable_screenErrorBoundary` prop → `unstable_settings.screenErrorBoundary` in `_layout.tsx`.

### 2.2 Header options worth knowing (SDK 57)

From <https://docs.expo.dev/router/advanced/stack>. All are `screenOptions` on `<Stack>` or per-route `options`.

`header` (custom fn) · `headerBackground` (fn) · `headerBlurEffect` (iOS, 21 values) · `headerBackButtonDisplayMode` (iOS: `'default' | 'generic' | 'minimal'`) · `headerBackButtonMenuEnabled` (iOS, default `true`) · `headerBackIcon` · `headerBackTitle` (iOS) · `headerBackTitleStyle` (iOS) · `headerBackVisible` · `headerLargeTitleEnabled` / `headerLargeTitleStyle` / `headerLargeStyle` / `headerLargeTitleShadowVisible` · `headerLeft` / `headerRight` (fns receiving `{ tintColor, canGoBack, label?, href? }`) · `headerSearchBarOptions` (native search bar; `placement` ∈ `automatic | stacked | inline | integrated | integratedButton | integratedCentered`) · `headerShadowVisible` · `headerShown` · `headerStyle` (only `backgroundColor`) · `headerTintColor` · `headerTitle` · `headerTitleAlign` (always `center` on iOS) · `headerTitleStyle` · `headerTransparent` · `unstable_headerInsets` (Android) · `unstable_headerLeftItems` / `unstable_headerRightItems` (iOS experimental).

**The `Stack.Screen` composition API (`<Stack.Title>`, `<Stack.Header>`) is alpha in SDK 55+.** For production, prefer the options-based API.

### 2.3 `useLocalSearchParams` / `useGlobalSearchParams` — exact overloads

From `build/hooks/useLocalSearchParams.d.ts`:

```ts
// untyped form
declare function useLocalSearchParams<TParams extends UnknownOutputParams = UnknownOutputParams>(): TParams;
// typed-route form
declare function useLocalSearchParams<TRoute extends RoutePath>(): RouteParams<TRoute>;
// typed route + extra search params
declare function useLocalSearchParams<TRoute extends RoutePath, TParams extends UnknownOutputParams = UnknownOutputParams>(): RouteParams<TRoute> & TParams;
```

`useGlobalSearchParams` has the identical three overloads. Key difference: local only updates when the route is focused; global updates always (use it for analytics/background). Types come from `build/typed-routes/types.d.ts`: `Href<T>`, `HrefObject`, `RoutePath`, `HrefInputParams`, `HrefOutputParams`.

### 2.4 `Redirect` — exact props (SDK 57)

From `build/link/Redirect.d.ts`:
```ts
type RedirectProps = {
  href: Href;                    // string | { pathname, params? }
  relativeToDirectory?: boolean; // default false (relative to the document)
  withAnchor?: boolean;
};
declare function Redirect({ href, relativeToDirectory, withAnchor }: RedirectProps): null;
```
Redirects on mount. For "redirect every time the screen is focused" use `router.replace()` inside `useFocusEffect` — <https://docs.expo.dev/router/reference/redirects>.

### 2.5 `not-found`

`src/app/+not-found.tsx`:
```tsx
import { Unmatched } from 'expo-router';
export default Unmatched;
```
Web serving order: `public/` → app routes → API routes → `+not-found` (404). <https://docs.expo.dev/router/error-handling>

### 2.6 Typed routes

`experiments.typedRoutes: true` (already in your `app.json`). Types are generated into `.expo/types/router.d.ts` on `expo start`; your `tsconfig.json` already includes `.expo/types/**/*.ts`. **For CI, run `npx expo customize tsconfig.json` on the CI box** (official instruction, <https://docs.expo.dev/router/reference/typed-routes>).

Two behaviours to know:
- **Relative paths are rejected by the type checker** (`<Link href="./about" />` errors). Use `useSegments()` to build absolute paths.
- Dynamic routes need the object form: `<Link href={{ pathname: '/user/[id]', params: { id: 1 } }} />`; the string form `'/user/[id]'` is a type error.

### 2.7 `Tabs` (JavaScript) and `Drawer`

- `Tabs` is **deprecated on the main entry point**; the build comment says *"Use `import { Tabs } from 'expo-router/js-tabs'` instead."* `expo-router/js-tabs` is present in 57.0.23.
- `Drawer` is bundled in `expo-router` since **SDK 56** and uses `react-native-drawer-layout` (already a transitive dep of 57.0.23). Import: `import { Drawer } from 'expo-router/drawer'`. It needs `react-native-reanimated` + `react-native-worklets` + `react-native-gesture-handler` on native — all three are already installed. <https://docs.expo.dev/router/advanced/drawer>
- `unstable_settings` in `_layout.tsx`: `anchor` (the modern replacement for the deprecated `initialRouteName`), plus per-group overrides via the array syntax `(foo,bar)`. <https://docs.expo.dev/router/advanced/router-settings>
- `unstable_settings` **does not work with async routes** (dev-only) — another reason to leave async routes off. <https://docs.expo.dev/router/advanced/router-settings>

### 2.8 Public export surface (SDK 57)

`build/exports.d.ts` + `build/index.d.ts` (which re-exports `./exports`, `./stack`, `./link`, `./color`):

Hooks: `useRouter`, `usePathname`, `useSegments`, `useLocalSearchParams`, `useGlobalSearchParams`, `useNavigationContainerRef`, `useRootNavigation`, `useRootNavigationState`, `useLoaderData`, `useCurrentRouteInfo`, `useRoute`, `useRoutePath`, `useScrollToTop`, `useNavigation`, `useFocusEffect`, `useIsFocused`, `useTheme`, `useUnstableGlobalHref`, `useSitemap`.

Values: `router` (`ImperativeRouter`), `Navigator`, `Slot`, `ExpoRoot`, `Unmatched`, `Sitemap`, `ErrorBoundary`, `SuspenseFallback`, `ThemeProvider`, `DarkTheme`, `DefaultTheme`, `LocaleProvider`, `StackRouter`, `TabRouter`, `Link`, `Redirect`, `Stack`, `Tabs`, `ExperimentalStack`, `NativeStack*` (types), `Badge`/`Icon`/`Label`/`VectorIcon` (the JS primitives — note these are the **SDK 54-era** primitives, superseded by `NativeTabs.Trigger.*`), `unstable_createStandardRouterNavigator`, `unstable_integrateWithRouter`, `unstable_navigationEvents`.

---

## 3. `expo-glass-effect` — full API and the correct fallbacks

**Platforms: iOS and tvOS only.** Front-matter says `platforms: ['ios', 'tvos', 'expo-go']`. The package's `expo-module.config.json` is `{"platforms": ["apple"], "apple": {"modules": ["GlassEffectModule"]}, "android": {}}` and there is **no `android/` directory** in the package. <https://docs.expo.dev/versions/latest/sdk/glass-effect/>

### 3.1 Exports

```ts
import {
  GlassView,
  GlassContainer,
  isLiquidGlassAvailable,
  isGlassEffectAPIAvailable,
} from 'expo-glass-effect';
```

### 3.2 `GlassViewProps` (exact — note what is NOT there)

| Prop | Type | Default |
| --- | --- | --- |
| `colorScheme` | `'auto' \| 'light' \| 'dark'` | `'auto'` |
| `glassEffectStyle` | `GlassStyle \| GlassEffectStyleConfig` | `'regular'` |
| `isInteractive` | `boolean` | `false` |
| `tintColor` | `string` | — |
| `ref` | `Ref<View>` | — |
| *inherited* | `ViewProps` (so `style`, `accessible`, `accessibilityLabel`, `onLayout`, …) | — |

**There is no `cornerRadius` prop.** Radius comes from `style={{ borderRadius: 12 }}` — every official example does this. Similarly there is no `blurEffect` prop (that's `expo-blur`/`NativeTabs`).

`GlassStyle = 'clear' | 'regular' | 'none'`.

`GlassEffectStyleConfig`:
```ts
{ style: GlassStyle; animate?: boolean /* default false */; animationDuration?: number /* seconds; system default if omitted */ }
```

`GlassContainerProps`: `spacing?: number` (the distance at which glass elements begin merging) + `ViewProps` + ref.

### 3.3 The two availability checks — and why you need both

- `isLiquidGlassAvailable(): boolean` — *iOS, tvOS*. "Indicates whether the app is using the Liquid Glass design." It validates the system version, the compiler, and the `UIDesignRequiresCompatibility` Info.plist setting. **It only checks component availability** — it can be `true` even when the user has disabled the effect via accessibility settings. For that, pair it with `AccessibilityInfo.isReduceTransparencyEnabled()`.
- `isGlassEffectAPIAvailable(): boolean` — *iOS only*. Runtime check added because **some iOS 26 betas crash** without the Liquid Glass API (expo/expo#40911). Check this before mounting `GlassView`.

On non-Apple platforms the shipped `build/isLiquidGlassAvailable.js` is literally:
```js
export function isLiquidGlassAvailable() { return false; }
```

### 3.4 Known issues you will hit

1. **Setting `opacity: 0` on `GlassView` or any ancestor kills the effect entirely.** Use `glassEffectStyle={{ style, animate: true, animationDuration }}` to fade. If you must use `opacity`, wrap it in an animated `View` and toggle `glassEffectStyle` between the target style and `'none'` (expo/expo#41024). Official workaround snippet is in the docs.
2. **`GlassView` is only available on iOS 26+** and "will fallback to regular `View` on unsupported platforms."

### 3.5 Correct Android and web fallback

**Pattern (this is what `expo-router` itself does — it depends on both `expo-glass-effect` and `expo-blur`):**

```tsx
import { GlassView, isLiquidGlassAvailable, isGlassEffectAPIAvailable } from 'expo-glass-effect';
import { BlurView, BlurTargetView } from 'expo-blur';

const useGlass = () =>
  isGlassEffectAPIAvailable() && isLiquidGlassAvailable();

export function FrostedSurface({ children, style, intensity = 60 }: Props) {
  if (useGlass()) return <GlassView style={style} glassEffectStyle="regular" tintColor="#0A1F1E22">{children}</GlassView>;
  return <BlurView style={style} intensity={intensity} tint="dark">{children}</BlurView>;
}
```

Caveats to encode:
- On Android, `BlurView` **without** `blurTarget` + `blurMethod` does nothing but paint a translucent view. See §4.
- Respect `AccessibilityInfo.isReduceTransparencyEnabled()` — return a solid `View` with `backgroundColor` instead of any blur. This is both an a11y requirement and Apple's HIG.
- Keep a plain-colour token in your theme as the terminal fallback so the component tree is identical on all three platforms and only the leaf changes.

---

## 4. `expo-blur` — props, tints, Android behaviour

**Platforms: Android, iOS, tvOS, Web** (all, and it is in Expo Go). <https://docs.expo.dev/versions/latest/sdk/blur-view/>

### 4.1 Exports

```ts
import { BlurView, BlurTargetView } from 'expo-blur';
```

### 4.2 `BlurViewProps` (exact)

| Prop | Type | Default | Platform |
| --- | --- | --- | --- |
| `intensity` | `number` (1–100) | `50` | all (animatable with Reanimated) |
| `tint` | `BlurTint` | `'default'` | all |
| `blurTarget` | `RefObject<View \| null>` | — | **Android** |
| `blurMethod` | `BlurMethod` | **`'none'`** | **Android** |
| `blurReductionFactor` | `number` | `4` | Android |
| *inherited* | `ViewProps` | | all |

`BlurMethod` (exact union): `'none' | 'dimezisBlurView' | 'dimezisBlurViewSdk31Plus'`
- `'none'` — *"Renders a semi-transparent view instead of rendering a blur effect."*
- `'dimezisBlurView'` — Dimezis/BlurView; *"may lead to decreased performance on Android SDK 30 and below"*.
- `'dimezisBlurViewSdk31Plus'` — RenderNode path on API 31+, **falls back to `'none'` on older Android**.

`BlurTint` (exact union, 21 values):
```
'light' | 'dark' | 'default' | 'extraLight' | 'regular' | 'prominent'
| 'systemUltraThinMaterial' | 'systemThinMaterial' | 'systemMaterial' | 'systemThickMaterial'
| 'systemChromeMaterial' | 'systemUltraThinMaterialLight' | 'systemThinMaterialLight'
| 'systemMaterialLight' | 'systemThickMaterialLight' | 'systemChromeMaterialLight'
| 'systemUltraThinMaterialDark' | 'systemThinMaterialDark' | 'systemMaterialDark'
| 'systemThickMaterialDark' | 'systemChromeMaterialDark'
```
> *"Every tint adds a translucent color layer on top of the blur. **No value renders the blur alone.**"* — so yes, you need a fallback colour regardless of platform. Design the tint as your surface colour.

### 4.3 Android: what "stable" actually requires

From the SDK 55+ docs:

> *"To blur the background of a view on Android, wrap the content to be blurred in a `BlurTargetView` component and pass its ref to the `BlurView`."*

```tsx
const targetRef = useRef<View>(null);
return (
  <View style={{ flex: 1 }}>
    <BlurTargetView ref={targetRef} style={StyleSheet.absoluteFill}>
      {/* everything that scrolls */}
    </BlurTargetView>
    <BlurView blurTarget={targetRef} intensity={100} blurMethod="dimezisBlurView" style={styles.bar}>
      {children}
    </BlurView>
  </View>
);
```

- **One `BlurTargetView` can back multiple `BlurView`s** as long as they all fit inside it — *"This is more efficient than creating multiple `BlurTargetView`s."*
- Performance: RenderNode blur requires **Android 12 / API 31**; below that Expo falls back to RenderScript. Use `dimezisBlurViewSdk31Plus` if you'd rather have a cheap no-op than a janky blur on old devices.

### 4.4 Two more documented gotchas

- **Known issue:** "The blur effect does not update when `BlurView` is rendered before dynamic content … For example: `<View><FlatList /><BlurView /></View>`." **Render the `BlurView` AFTER the list.** This matters directly for a sticky header over an activity list.
- **`borderRadius` is not applied on `BlurView`** on Android and iOS. Use `overflow: 'hidden'` on the style instead.

---

## 5. `expo-symbols` — platforms, API, and verified icon names

**Platforms: `Android, iOS, tvOS, Web` — and it is in Expo Go.** Front-matter: `platforms: ['android', 'ios', 'tvos', 'web', 'expo-go']`, `isBeta: true`. The old "iOS-only SF Symbols" framing is out of date for SDK 57: *"On iOS and tvOS, it uses SF Symbols. On Android and web, it uses Material Symbols."* <https://docs.expo.dev/versions/latest/sdk/symbols/>

### 5.1 API

```tsx
import { SymbolView } from 'expo-symbols';
import bold from 'expo-symbols/androidWeights/bold';

<SymbolView
  name={{ ios: 'house.fill', android: 'home', web: 'home' }}
  size={24}                 // default 24
  tintColor="#00DC82"
  weight={{ ios: 'bold', android: bold }}   // or the string 'semibold' on iOS
  type="monochrome"         // iOS: 'monochrome' | 'hierarchical' | 'palette' | 'multicolor'
  scale="medium"            // iOS: 'default'|'unspecified'|'small'|'medium'|'large'
  resizeMode="scaleAspectFit"               // iOS ContentMode
  animationSpec={{ effect: { type: 'pulse', direction: 'up' }, speed: 0.5 }}
  fallback={<Text>?</Text>}                 // rendered when the symbol is undefined for the platform
/>
```

- **A bare string `name` is treated as an SF Symbol and renders on iOS only.** On Android and web you *must* pass the object form (or a `fallback`).
- Android weight imports: `expo-symbols/androidWeights/{thin,extraLight,light,regular,medium,semiBold,bold}`.
- `Symbol.unstable_getMaterialSymbolSourceAsync(symbol, size, color): Promise<ImageSourcePropType | null>` (Android) — renders a Material Symbol to an image source, "useful for APIs that require an `ImageSourcePropType` instead of a component, such as tab bar icons."

### 5.2 SF Symbol names for this app's tabs — every one grep-verified

Verified against `sf-symbols-typescript@2.2.0/dist/index.d.ts` (the `SFSymbol` union that `expo-symbols` and `NativeTabs.Trigger.Icon`'s `sf` prop are typed against).

| Tab / use | `sf` default → selected | Verified? |
| --- | --- | --- |
| Home | `house` → `house.fill` | ✅ both |
| Usage / charts | `chart.bar.xaxis` → `chart.bar.fill` | ✅ both |
| Usage (alt) | `chart.line.uptrend.xyaxis`, `chart.pie` → `chart.pie.fill` | ✅ |
| Keys / API keys | `key` → `key.fill` | ✅ both |
| Settings | `gearshape` → `gearshape.fill` | ✅ both |
| **⚠️ do not use** | `gear.fill` | ❌ **does not exist in the `SFSymbol` union** |
| Activity / list | `list.bullet.rectangle` → `list.bullet.rectangle.fill` | ✅ both |
| Activity (alt) | `list.bullet`, `list.bullet.rectangle.portrait` → `…portrait.fill` | ✅ |
| Timeline / clock | `clock` → `clock.fill` | ✅ both |
| Models / catalog | `cube` → `cube.fill`; or `shippingbox` → `shippingbox.fill` | ✅ both pairs |
| Models (alt) | `square.stack.3d.up` → `square.stack.3d.up.fill` | ✅ both |
| Credits / billing | `dollarsign.circle` → `dollarsign.circle.fill` | ✅ both |
| Credits (alt) | `creditcard` → `creditcard.fill`, `banknote`, `dollarsign`, `dollarsign.square` | ✅ |
| Misc (all verified) | `bolt`→`bolt.fill`, `tray.full`→`tray.full.fill`, `doc.text`→`doc.text.fill`, `shield.fill`, `lock`, `lock.shield`, `sparkles`, `server.rack`, `cpu.fill`, `terminal.fill`, `building.2`, `info.circle`, `checkmark.seal`, `exclamationmark.triangle`, `creditcard.trianglebadge.exclamationmark`, `chart.bar.doc.horizontal`, `gauge.with.dots.needle.67percent`, `key.slash`, `key.viewfinder`, `key.horizontal.fill`, `square.grid.2x2`→`.fill`, `arrow.clockwise`, `arrow.triangle.2.circlepath`, `clock.arrow.circlepath`, `chevron.right`, `xmark`, `magnifyingglass` | ✅ |

### 5.3 Material Symbol names for the same tabs — every one verified

Verified against `expo-symbols@57.0.3/build/android/symbols.json` (4,055 keys; `AndroidSymbol = keyof typeof symbols`).

| Tab | `md` name | Verified? |
| --- | --- | --- |
| Home | `home`, `home_filled` | ✅ |
| Usage | `bar_chart`, `stacked_bar_chart`, `insights`, `trending_up`, `waterfall_chart` | ✅ |
| Keys | `key`, `key_off`, `key_vertical`, `vpn_key`, `token` | ✅ |
| Settings | `settings`, `tune` | ✅ |
| Activity | `list`, `list_alt`, `history`, `receipt_long`, `monitoring` | ✅ |
| Timeline | `schedule`, `access_time`, `access_time_filled` | ✅ |
| Models | `deployed_code`, `view_in_ar`, `inventory_2`, `account_tree`, `grid_view` | ✅ (`deployed_code_filled` ❌ does not exist) |
| Credits | `payments`, `credit_card`, `account_balance_wallet`, `savings`, `sell`, `toll` | ✅ |

**Android caveat (from the official docs):** *"On Android, the built-in `md` prop only renders outlined Material Symbols."* There is no Material *filled* variant in the `md` set. For a distinct selected icon on Android, either:
1. pass the same `md` string for both states, or
2. use a vector icon font via `getImageSourceSync`:
```tsx
import MaterialDesignIcons from '@react-native-vector-icons/material-design-icons';
const homeIcon = MaterialDesignIcons.getImageSourceSync('home', 24, 'black');   // compute at MODULE scope — it is sync
<NativeTabs.Trigger.Icon sf={{ default: 'house', selected: 'house.fill' }} src={{ default: outline, selected: filled }} />
```
That requires `npx expo install @react-native-vector-icons/material-design-icons @react-native-vector-icons/get-image` **and a development build** (the native module must be linked). On iOS `sf` wins over `src`; on Android `src` is the fallback. Distinct `src` states on Android need **SDK 56+** (react-native-screens 4.25+) — you have 4.26, so ✅.

### 5.4 Tab-bar-specific note

`NativeTabs.Trigger.Icon` is the right API for tab bars (it hands the symbol straight to `UITabBarItem` / Material `BottomNavigationView`, so it is a real system icon, not a rasterised image). Use `<SymbolView>` for in-screen icons. Only use `Symbol.unstable_getMaterialSymbolSourceAsync` if you specifically need an `ImageSourcePropType` for a native API.

---

## 6. `@expo/ui` — native SwiftUI / Jetpack Compose primitives

**`@expo/ui@57.0.20`** is a **direct dependency of `expo-router@57.0.23`** (`"@expo/ui": "^57.0.20"` in its `dependencies`), and it resolves from the project root today (`node_modules/@expo/ui`). Latest published version is exactly `57.0.20`, so `~57.0.20` is the right pin if you declare it.

> ⚠️ **There is no `/versions/latest/sdk/expo-ui` page on docs.expo.dev (HTTP 404).** Everything in this section is read from the installed `build/**` type declarations. Treat it as supported-but-undocumented.

### 6.1 Entry points (from `package.json#exports`)

| Subpath | Contents |
| --- | --- |
| `@expo/ui` | **`universal`** — cross-platform RN-implemented primitives |
| `@expo/ui/swift-ui` | iOS/tvOS SwiftUI + `UIVisualEffectView` bindings |
| `@expo/ui/swift-ui/modifiers` | `glassEffect()`, `glassEffectId()`, etc. |
| `@expo/ui/jetpack-compose` | Android Compose bindings |
| `@expo/ui/jetpack-compose/modifiers` | Compose modifiers |
| `@expo/ui/community/datetime-picker` | **New cross-platform date/time picker** |
| `@expo/ui/community/{bottom-sheet,segmented-control,picker,slider,masked-view,menu,pager-view}` | more community components |
| `@expo/ui/babel-plugin` | Babel plugin (opt-in) |

Peer deps: `@babel/core: *`, `expo: *`, `react: *`, `react-dom: *`, `react-native: *`, `react-native-worklets: *` — all satisfied.

### 6.2 Universal (`@expo/ui`) — safe on every platform

`Host`, `Column`, `Row`, `Text`, `Button`, `ScrollView`, `Switch`, `Slider`, `Checkbox`, `BottomSheet`, `Collapsible`, `FieldGroup`, `Icon`, `List`, `ListItem`, `Picker`, `RNHostView`, `Spacer`, `State` (+`useNativeState`), `TextInput` (+`TextInputProps`, `TextInputRef`), and types `UniversalStyle`, `UniversalAlignment`, `UniversalBaseProps`.

### 6.3 `Chart` — Swift Charts, iOS 16+ (**directly relevant to your chart tab**)

`@expo/ui/swift-ui` → `Chart`:

```ts
type ChartType = 'line' | 'point' | 'bar' | 'area' | 'pie' | 'rectangle';
type PointStyle = 'circle' | 'square' | 'diamond';
type ChartDataPoint = { x: string | number; y: number; color?: ColorValue };

interface ChartProps extends CommonViewModifierProps {
  data: ChartDataPoint[];
  type?: ChartType;              // default 'line'
  showGrid?: boolean;
  animate?: boolean;
  showLegend?: boolean;          // only when data points have NO individual colours
  referenceLines?: ChartDataPoint[];
  lineStyle?:   { dashArray?: number[]; width?: number; pointStyle?: PointStyle; pointSize?: number; color?: ColorValue };
  pointStyle?:  { pointStyle?: PointStyle; pointSize?: number };
  areaStyle?:   { color?: ColorValue };
  barStyle?:    { cornerRadius?: number; width?: number };
  pieStyle?:    { innerRadius?: number; angularInset?: number };
  rectangleStyle?: { color?: ColorValue; cornerRadius?: number };
  ruleStyle?:   { color?: ColorValue; lineWidth?: number; dashArray?: number[] };
}
```
Notes: `pie` requires iOS 17+. `showLegend` is suppressed when individual `dataPoint.color` values are set. **There is no `accessibilityLabel` prop on `Chart`** — see §11.1 for the a11y strategy.

### 6.4 Other native primitives worth knowing

- `Gauge` (SwiftUI): `{ value, min = 0, max = 1, children, currentValueLabel, minimumValueLabel, maximumValueLabel }` — perfect for a credits/spend ring.
- `DatePicker` (SwiftUI): `{ title?, selection?: Date, range?: { start?: Date; end?: Date }, displayedComponents?: ('date'|'hourAndMinute')[], onDateChange?: (d: Date) => void, children? }`.
- Android Compose: `DatePicker`, `PullToRefreshBox`, `Carousel`, `SearchBar`, `DockedSearchBar`, `Snackbar`, `Chip`, `Card`, `Badge`, `BadgedBox`, `IconButton`, `FloatingActionButton`, `ModalBottomSheet`, `LazyColumn`, `LazyRow`, `SegmentedButton`, `NavigationBar`, `Tooltip`, `LoadingIndicator`, `AnimatedVisibility`, `FlowRow`, `Progress`.
- iOS: `List`, `Form`, `Section`, `DisclosureGroup`, `SwipeActions`, `ContextMenu`, `Popover`, `Mask`, `Background`, `Overlay`, `Grid`, `TabView`, `Toolbar`, `Menu`, `Stepper`, `Toggle`, `SyncToggle`, `Picker`, `Slider`, `Alert`, `ConfirmationDialog`, `ContentUnavailableView`, `ShareLink`, `ProgressView`, `NavigationStack`/`NavigationSplitView`/`NavigationLink`/`NavigationDestination`, `GlassEffectContainer`, `Namespace`, `Link`.
- `RNHostView` exists on all three — it's the escape hatch for embedding a React view inside a native container.

**Platform dispatch:** `@expo/ui` (universal) is the only entry point that works on web. `swift-ui` / `jetpack-compose` are iOS-only / Android-only. Expect to write `Component.ios.tsx` / `Component.android.tsx` / `Component.web.tsx` trios (the platform-specific-modules pattern, <https://docs.expo.dev/router/advanced/platform-specific-modules>) with a `react-native-svg` + Reanimated shared implementation as the default. **VERIFIED-LIVE:** all three of `@expo/ui`, `@expo/ui/swift-ui`, and `@expo/ui/community/datetime-picker` import cleanly under the project's Jest config without extra `transformIgnorePatterns` (they're matched by the existing `@expo(nent)?/.*` alternative).

---

## 7. `expo-secure-store` in SDK 57

**Platforms: Android, iOS, tvOS** (no web). In Expo Go. <https://docs.expo.dev/versions/latest/sdk/securestore/>

### 7.1 Complete API surface (from `build/SecureStore.d.ts` + `build/SecureStore.js`)

```ts
// constants (all KeychainAccessibilityConstant = number)
AFTER_FIRST_UNLOCK, AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,  // 2nd one @deprecated
ALWAYS,                      // @deprecated
ALWAYS_THIS_DEVICE_ONLY,     // @deprecated
WHEN_PASSCODE_SET_THIS_DEVICE_ONLY,
WHEN_UNLOCKED,               // the default for keychainAccessible
WHEN_UNLOCKED_THIS_DEVICE_ONLY

// methods
isAvailableAsync(): Promise<boolean>          // true on Android + iOS
getItemAsync(key, options?): Promise<string | null>
setItemAsync(key, value, options?): Promise<void>
getItem(key, options?): string | null        // SYNC — blocks the JS thread
setItem(key, value, options?): void          // SYNC — blocks the JS thread
deleteItemAsync(key, options?): Promise<void>
canUseBiometricAuthentication(): boolean     // false on tvOS

// options
type SecureStoreOptions = {
  keychainService?: string;        // Android: key-pair Alias; iOS: kSecAttrService. REQUIRED to read back.
  requireAuthentication?: boolean; // Android: setUserAuthenticationRequired(true) (API 23+)
                                  // iOS: biometryCurrentSet
  authenticationPrompt?: string;   // the message shown during the biometric prompt
  keychainAccessible?: KeychainAccessibilityConstant;  // iOS. Default WHEN_UNLOCKED
  accessGroup?: string;            // iOS keychain sharing
};
```

### 7.2 "Any NEW options vs what was known before?" — **No.**

I diffed the docs table against the shipped `.d.ts`: they are identical. There is **no `authenticationType`** (the old `AuthenticationType` enum is gone), **no `requireBiometrics`**, **no `authenticationPrompt` per-platform split**. The five options above are the whole set.

### 7.3 `getAllKeysAsync` does not exist — fix your jest mock

`build/SecureStore.js` exports exactly: the 7 constants + `isAvailableAsync`, `deleteItemAsync`, `getItemAsync`, `setItemAsync`, `setItem`, `getItem`, `canUseBiometricAuthentication`. **`getAllKeysAsync` is not there**, and the Android native module (`SecureStoreModule.kt`) only registers `setValueWithKeySync`, `getValueWithKeySync`, `canUseBiometricAuthentication` plus their async twins.

Your `jest.setup.ts` mocks `getAllKeysAsync`. It's harmless today (nothing calls it) but it will let a typo ship. **Delete it from the mock.** (VERIFIED-LIVE: read `node_modules/.pnpm/expo-secure-store@57.0.4/build/SecureStore.js`.)

### 7.4 Size limit

> *"Large payloads can be rejected by the underlying platform. Historically, some iOS releases refused values above roughly **2048 bytes**. Expo does not enforce a limit, so make sure to handle native errors if you plan to store very large strings."* — <https://docs.expo.dev/versions/latest/sdk/securestore/>

Practical rule for this app: **store only the API key(s) in SecureStore.** Keys are ~50 bytes. Anything larger (a keys index, a settings blob) goes in AsyncStorage — with the SecureStore value being a small ID you can re-resolve.

### 7.5 Android restore behaviour

`expo-secure-store` writes to `SharedPreferences` encrypted with the Android Keystore. The Keystore entries are **deleted on uninstall**, so they cannot be decrypted after a restore — Auto Backup must exclude them.

- If you have **no custom backup config**, Expo auto-configures it to ignore `expo-secure-store` data. Your `app.json` already has `["expo-secure-store", { "configureAndroidBackup": true, … }]`, which is the default and correct. ✅
- If you *do* add your own backup rules, you must exclude `sharedpref/SecureStore` **and** set `configureAndroidBackup: false`. The exact XML is in the docs (`<data-extraction-rules>` for Android 12+, `<full-backup-content>` for Android 11-).

### 7.6 Uninstall semantics (matters for the "add a key" UX)

- **Android:** data is **not** preserved across uninstall.
- **iOS:** data **is** preserved across uninstall/reinstall with the same bundle ID, because it lives in the Keychain. This is expected; do not rely on it.
- Anything stored with `requireAuthentication: true` becomes **permanently unreadable** if the user changes their biometrics (adds a fingerprint, changes a face profile). Handle `getItemAsync` returning `null` as "key invalidated → prompt the user to re-enter it".

### 7.7 Expo Go caveat

`requireAuthentication` **does not work in Expo Go** when biometric auth is available, because Expo Go's Info.plist lacks `NSFaceIDUsageDescription`. Your plugin config sets `faceIDPermission` correctly, so this only affects dev testing — **test `requireAuthentication` in a development build on a real device** (simulators do not enforce biometrics).

### 7.8 Export compliance

Your `app.json` currently has `"ios": { "infoPlist": { "ITSAppUsesNonExemptEncryption": false } }`. The **documented** key is different — it is `ios.config.usesNonExemptEncryption`, not `infoPlist.ITSAppUsesNonExemptEncryption`:

```json
"ios": { "config": { "usesNonExemptEncryption": false } }
```
(<https://docs.expo.dev/versions/latest/sdk/securestore/#exempting-encryption-prompt>). **Flag: verify which one Expo 57 actually reads and use the documented one.** (unverified — I did not confirm whether `infoPlist.ITSAppUsesNonExemptEncryption` is still honoured.)

---

## 8. Testing in SDK 57 — the whole story

### 8.1 The verdict

**Yes, `jest-expo@57.0.5` + `@testing-library/react-native@14.0.1` + `test-renderer@1.3.0` is the correct SDK 57 stack, and your `package.json` has it right.** VERIFIED-LIVE: a test suite using all three passed under your current config.

**`react-test-renderer` is genuinely dead.** Expo's own docs mark it deprecated:
> *"`@testing-library/react-native` replaces the deprecated `react-test-renderer` because `react-test-renderer` does not support React 19 and above. Remove the deprecated library from your project if you are currently using it."* — <https://docs.expo.dev/develop/unit-testing>

`react-test-renderer@19.2.3` is still present in the tree (pulled in by `@react-native/jest-preset`), but **do not use it**. RNTL 14's peer is:
```json
{ "jest": ">=29.0.0", "react": ">=19.0.0", "react-native": ">=0.78", "test-renderer": "^1.0.0" }
```
RNTL 13.x still peers on `react-test-renderer`, so **you cannot downgrade RNTL** — the ecosystem has no working RNTL-13-on-React-19 path.

### 8.2 The critical behavioural change: `render()` is now ASYNC

`@testing-library/react-native@14.0.1/dist/render.d.ts`:
```ts
export declare function render<T>(element: React.ReactElement<T>, options?: RenderOptions): Promise<{ ... }>;
export type RenderResult = Awaited<ReturnType<typeof render>>;
```
**Every** call site must be `await render(...)` or `const r = await render(...)`. `screen` is only populated after the promise resolves. This matches Expo's own doc example, which uses `const { getByText } = await render(<HomeScreen />);`. VERIFIED-LIVE.

Also: `fireEvent`, `unmount`, and `rerender` all return Promises in v14.

### 8.3 `expo-router/testing-library` is broken against RNTL 14 — use this recipe

`expo-router@57.0.23/build/testing-library/index.js` does:
```js
const result = rnTestingLibrary.render(<ExpoRoot .../>, options);
return Object.assign(result, { getPathname, getSegments, getSearchParams, getPathnameWithParams, getRouterState });
```
It assumes `render` is **synchronous**. Two consequences, both VERIFIED-LIVE:

- `expect(screen).toHavePathname('/x')` (the exact form in the Expo docs) throws **`screen.getPathname is not a function`** — the matchers call `screen.getPathname()`, but those methods are attached to the *render result*, and RNTL 14's `screen` is a separate object.
- `testRouter.navigate/push/replace/back/setParams` all end in `expect(rnTestingLibrary.screen).toHavePathnameWithParams(...)` and throw the same way.
- SDK 58 has not fixed it: `packages/expo-router/src/testing-library/index.tsx` on `main` still carries `// TODO: Remove `renderAsync` when we migrate to RNTL v14.` and `renderRouter` still calls the sync `render`.

**Working recipe (VERIFIED-LIVE, passes):**
```tsx
import { Text } from 'react-native';
import { renderRouter, screen } from 'expo-router/testing-library';

test('navigates', async () => {
  const C = () => <Text>route-a</Text>;
  const r: any = renderRouter({ index: C, 'directory/a': C }, { initialUrl: '/directory/a' });
  await r;                                     // unwrap RNTL 14's async render
  expect(await screen.findByText('route-a')).toBeTruthy();
  expect(r).toHavePathname('/directory/a');    // assert on the RESULT, not on `screen`
  expect(r.getPathname()).toBe('/directory/a');
});
```
Avoid `testRouter.*`. Also note `renderRouter` calls `jest.useFakeTimers()` and never restores them — call `jest.useRealTimers()` in `afterEach` if you use real timers elsewhere.

### 8.4 `transformIgnorePatterns` — depends on your pnpm linker

`jest-expo@57.0.5/jest-preset.js` ships its own, already pnpm-aware:
```js
jestPreset.transformIgnorePatterns = [
  '/node_modules/(?!(.pnpm|react-native|@react-native|@react-native-community|expo|@expo|@expo-google-fonts|react-navigation|@react-navigation|@sentry/react-native|native-base|standard-navigation))',
  '/node_modules/react-native-reanimated/plugin/',
  '/node_modules/@react-native/babel-preset/',
];
```
It **does not** include `react-native-svg`, `react-native-reanimated`, or `react-native-worklets`.

**Your `jest.config.js` overrides it with the npm-style pattern** (no `.pnpm` alternative) plus svg/reanimated/worklets. Under pnpm's **isolated** linker this is fatal: paths are `node_modules/.pnpm/<pkg>@…/node_modules/<pkg>/…`, the negative lookahead succeeds at the `.pnpm` segment, the pattern matches, and the file is skipped. VERIFIED-LIVE failure:
```
● Test suite failed to run
  Must use import to load ES Module: …/.pnpm/@react-native+jest-preset@0.86.3…/jest/setup.js
```

**Under `nodeLinker: "hoisted"` (what your `.npmrc` asks for and what is currently installed) your pattern is correct**, and the whole suite passes — VERIFIED-LIVE.

The trap: `node_modules/.modules.yaml` said `"nodeLinker": "isolated"` earlier in this session and `"hoisted"` after a reinstall, while `.npmrc` says `node-linker=hoisted` in both. Your `transformIgnorePatterns` correctness therefore depends on an environment variable you do not control in `jest.config.js`. **Make it robust** — the pnpm-aware pattern works under *both* linkers, so use it and append the three extra packages:

```js
transformIgnorePatterns: [
  '/node_modules/(?!(.pnpm|react-native|@react-native|@react-native-community|expo|@expo|@expo-google-fonts|react-navigation|@react-navigation|@sentry/react-native|native-base|standard-navigation|react-native-svg|react-native-reanimated|react-native-worklets))',
  '/node_modules/react-native-reanimated/plugin/',
  '/node_modules/@react-native/babel-preset/',
],
```
(Or simply delete the key and add `react-native-svg|react-native-reanimated|react-native-worklets` — but you must keep the two "do not transform" lines, which the preset supplies.)

### 8.5 Missing required peer

`jest-expo@57.0.5` declares:
```json
"peerDependencies": { "expo": "*", "react-native": "*", "@react-native/jest-preset": "^0.86.3", "react-server-dom-webpack": "~19.0.4 || ~19.1.5 || ~19.2.4" }
```
`@react-native/jest-preset` is **not in your `package.json`**. It resolves today only because `.npmrc` sets `auto-install-peers=true` (and in the earlier isolated install it was a transitive peer of `react-native`). Add it explicitly — see the package block in §0.

### 8.6 The rest of the recommended config

Per <https://docs.expo.dev/develop/unit-testing>:
- Add `"types": ["jest"]` to `tsconfig.json` `compilerOptions` for TS Jest globals. **Your `tsconfig.json` does not have a `types` array** — add it.
- Run `npx expo customize tsconfig.json` on CI so typed-routes are generated before `tsc --noEmit`.
- Tests must **not** live inside the `app` directory (everything there must be a route). Your `testMatch` is `<rootDir>/src/**/*.test.ts(x)` — correct, since routes go in `src/app/`.
- `collectCoverageFrom: ['src/**/*.{ts,tsx}', …]` — fine.
- For UI, prefer E2E (Maestro) over snapshots; Expo explicitly discourages snapshot unit tests.

### 8.7 Reanimated mock

Your `jest.setup.ts` does `jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'))`. In Reanimated 4 that mock path still resolves, but the canonical SDK 57 advice is `require('react-native-reanimated').setUpTests()` in a `setupFiles` entry (not `setupFilesAfterEach`), plus the `react-native-worklets/plugin` babel transform. Since you already have it passing, leave it — but if you write worklet-driven gestures, expect friction.

---

## 9. `react-native-svg@15.15.5` on the New Architecture

- **New Arch: fully supported, no caveats.** `package.json` has `codegenConfig: { name: "rnsvg", type: "all" }` — a Fabric component library. The upstream README states Fabric support has been there since v13.0.0. (<https://github.com/react-native-community/react-native-svg>)
- **No config plugin needed.** Expo's page lists it under third-party libraries with `inExpoGo: true` — <https://docs.expo.dev/versions/latest/sdk/svg>. `npx expo install react-native-svg` is all.
- **Version note:** SDK 57's `bundledNativeModules.json` pins `15.15.4`, not `15.15.5`. `expo install --check` flags it. The difference is patch-level and the peer range is `react: "*" / react-native: "*"`, so it's cosmetic — but if you want an off-matrix-free build, drop to `15.15.4`.
- **Accessibility support (relevant to §11.1):** from `lib/typescript/lib/extract/types.d.ts`:
  ```ts
  export interface AccessibilityProps { accessibilityLabel?: string; accessible?: boolean; testID?: string }
  export interface CommonPathProps extends /* … */ AccessibilityProps {}
  ```
  So `<Svg>` **and every shape** (`<Rect>`, `<Circle>`, `<Path>`, …) accept `accessible` + `accessibilityLabel` + `testID`. There is **no** `accessibilityRole`, `accessibilityValue`, or `aria-*` on SVG elements. Docs tip: keep the `viewBox` for best Android results.

---

## 10. `expo-router` static web export (`web.output: "static"`) — gotchas for a data-heavy app

Setup is already correct in your `app.json` (`web.bundler: "metro"`, `web.output: "static"`). <https://docs.expo.dev/router/web/static-rendering>

### 10.1 The five things that will bite

1. **Async routes are OFF by default on every platform in SDK 57.**
   > *"In SDK 58 and later, async routes are enabled by default on web… In SDK 57 and earlier, async routes require an explicit opt-in on every platform."* — <https://docs.expo.dev/router/web/async-routes>
   Leave it off. It also breaks `unstable_settings` (§2.7) and *"When bundling for production **on native platforms**, all suspense boundaries will be disabled and there will be no loading states."* (`unstable_useServerDataLoaders` is also experimental and `static`-only — don't build on it.)

2. **Dynamic routes need `generateStaticParams`, and this app has no server.**
   > *"This means dynamic routes (for example, `src/app/[id].tsx`) will not arbitrarily work. You may need to build a serverless function to handle dynamic routes."*

   For OpenRouter specifically: **your `src/app/keys/[id].tsx`-style detail screens are anonymous-by-design** — the only way to render them is client-side after the user has a key in the vault. So either (a) don't make them dynamic routes, or (b) export them with `generateStaticParams` returning a small static set and handle the rest client-side.

3. **Static render runs in Node with no browser/native APIs.** `generateStaticParams` has `__dirname`, `process.cwd()`, `process.env` — but *not* `localStorage`, `document`, `expo-secure-store`, or any Expo native module. (Use `process.cwd()`, not `__dirname` — the bundler relocates files.)

4. **`+html.tsx` runs in Node only.** Global CSS must NOT be imported there. Put providers in `_layout.tsx`; put `<head>` and `<ScrollViewStyleReset />` in `+html.tsx`. `children` already includes `<div id="root" />`.

5. **`/assets` is a reserved path** — don't put anything in `public/assets/`. <https://docs.expo.dev/router/reference/reserved-paths>

### 10.2 Things you should adopt for a data-heavy app

- **`+html.tsx`** with `<ScrollViewStyleReset />` and `<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />` — otherwise mobile-web scroll behaviour diverges from native.
- **`Head` from `expo-router/head`** per route for `<title>`/`<meta>`, and the `origin` config-plugin option so `fetch` polyfills relative requests correctly in production:
  ```json
  ["expo-router", { "origin": "https://<your-host>", "asyncRoutes": false }]
  ```
  (This also *replaces* the bare `"expo-router"` string entry currently in your `app.json` plugins array — config-plugin options require the tuple form.)
- **API routes are SDK 58+ only** in combination with static output (`apiRoutes: true` → `dist/server` + `dist/client`, requires a deployed server). Not available to you. Build the web client against the OpenRouter API directly.
- **`public/`** for `favicon.ico`, `apple-app-site-association`, OpenGraph images. `dist/` is not a SPA — no client-side catch-all rewrite.

---

## 11. Don't hand-roll these: native pickers, pull-to-refresh, and chart accessibility

### 11.1 Screen readers and chart data

There is **no drop-in accessible-chart package** I could verify (WebSearch was down, so treat third-party chart libraries as `unverified`). What *is* officially available:

- **RN accessibility primitives** (<https://reactnative.dev/docs/0.86/accessibility>): `accessible`, `accessibilityLabel`, `accessibilityRole` (`'adjustable' | 'alert' | 'button' | 'checkbox' | 'combobox' | 'header' | 'image' | 'link' | 'list' | 'menu' | 'meter' | 'none' | 'progressbar' | 'radio' | 'scrollbar' | 'search' | 'slider' | 'spinbutton' | 'summary' | 'switch' | 'tab' | 'tablist' | 'text' | 'timer' | 'toolbar'`), `accessibilityValue: { min, max, now, text }`, `accessibilityState`, `accessibilityLiveRegion` (`'none' | 'polite' | 'assertive'`), `accessibilityHint`, `importantForAccessibility`, plus the web-side `aria-*` family (`aria-label`, `aria-valuenow/min/max/text`, `aria-hidden`, `aria-live`, `aria-checked`, `aria-busy`, `aria-expanded`, `aria-disabled`).
- **`react-native-svg` accepts `accessible` + `accessibilityLabel` on `<Svg>` and on every shape** (§9). That is enough to make an SVG chart a single labelled node.

**Recommended pattern (no new dependency):**
1. Put the whole chart in a `<View accessible accessibilityRole="image" accessibilityLabel={summary}>` where `summary` is a one-sentence human description ("Bar chart of spend by day, last 7 days. Peak $4.20 on Tuesday.").
2. Ship a **"View as table"** disclosure underneath — a plain `<View>` of `<Text>` rows (`accessibilityRole="table"` isn't a thing; use a list). This is the pattern every serious a11y guide recommends and it is what makes the data actually usable non-visually.
3. For a scrubbable series, add one `accessibilityRole="adjustable"` node with `accessibilityValue={{ min: 0, max: n-1, now: index, text: formattedPoint }}` and an `onAccessibilityAction` for `increment`/`decrement`. That is the closest thing RN has to a screen-reader-draggable chart.
4. Announce refreshes with `accessibilityLiveRegion="polite"` on a status `<Text>` and/or `AccessibilityInfo.announceForAccessibility(...)`.

If you adopt `@expo/ui` `Chart` on iOS, it has **no** `accessibilityLabel` prop — so wrap it in the `accessibilityRole="image"` container and provide the table regardless.

### 11.2 Native date/time pickers — two real options

| Option | Version for SDK 57 | Notes |
| --- | --- | --- |
| **`@react-native-community/datetimepicker`** | **`9.1.0`** (from `bundledNativeModules.json` sdk-57; npm `latest` is `9.2.1` — use `npx expo install` to get 9.1.0) | The long-standing, officially documented option. In Expo Go. Expo's own page: <https://docs.expo.dev/versions/latest/sdk/date-time-picker> |
| **`@expo/ui/community/datetime-picker`** | ships inside `@expo/ui@57.0.20` | New, undocumented, cross-platform. `import { DateTimePicker } from '@expo/ui/community/datetime-picker'` |

`DateTimePickerProps` (from the installed `@expo/ui` build) — note the **new, non-deprecated** API, which is better than the classic one:
```ts
value: Date;
onValueChange?: (e: { nativeEvent: { timestamp: number; utcOffset: number } }, date: Date) => void;
onDismiss?: () => void;                       // Android only; the classic onChange type is @deprecated
mode?: 'date' | 'time' | 'datetime';          // default 'date'
minimumDate?: Date; maximumDate?: Date;
display?: 'default' | 'spinner' | 'compact' | 'inline' | 'calendar' | 'clock';
presentation?: 'inline' | 'dialog';           // default 'dialog' on Android; ignored on iOS (always inline)
positiveButton?: { label?: string };          // Android
negativeButton?: { label?: string };          // Android
is24Hour?: boolean;                           // Android
accentColor?: string; disabled?: boolean;     // iOS
locale?: string; themeVariant?: 'dark' | 'light'; timeZoneName?: string;  // iOS
testID?: string; style?: ViewProps['style'];
```
This is a genuinely good fit for the activity screen's date-range filter (Android inline pickers avoid the dialog dance). **Recommend: use `@react-native-community/datetimepicker@9.1.0` for the first cut** (it is on the SDK 57 support matrix and in Expo Go), and evaluate `@expo/ui`'s picker once it is documented. If you take the `@expo/ui` route, add `"@expo/ui": "~57.0.20"` to `dependencies` so pnpm's isolated linker can resolve it from app code.

Also available and already installed: `@expo/ui/community/segmented-control`, `slider`, `picker`, `bottom-sheet`, `menu`, `pager-view`, `masked-view`; and in `@expo/ui/jetpack-compose`: `PullToRefreshBox`, `SearchBar`, `DockedSearchBar`, `Snackbar`, `Chip`, `Carousel`, `HorizontalPager`, `ModalBottomSheet`.

### 11.3 Pull-to-refresh — use the built-in, it is fine

`RefreshControl` from `react-native` is the answer on all platforms and needs no new dependency:
```tsx
<ScrollView refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor="#00DC82" />} />
```
`RefreshControl` composes correctly with react-query's `refetch`. Two native-tab interactions to remember: the `ScrollView` must be the **first child** of the screen component (or the wrapper needs `collapsable={false}`) or scroll-to-top / scroll-edge detection breaks, and the tab bar is **overlaid** by the keyboard on Android unless you set `tabBarRespectsIMEInsets` (Android 11+). `@expo/ui/jetpack-compose`'s `PullToRefreshBox` is Android-only and adds nothing here.

### 11.4 List performance (for the activity log)

`@shopify/flash-list@2.0.2` is the SDK 57 bundled version (<https://docs.expo.dev/versions/latest/sdk/flash-list>). It is **not** installed. If the activity list gets long, this is the highest-leverage add. Caveat from §1.5: native tabs have limited `FlatList` integration — no scroll-to-top, no minimize-on-scroll, unreliable scroll-edge detection → set `disableTransparentOnScrollEdge` on that tab's `NativeTabs.Trigger`.

---

## 12. Font strategy and tabular numerals

### 12.1 Variable fonts: **not available on native in SDK 57**

> *"A variable font holds many faces in one file… Both the config plugin and the `useFonts` hook accept variable fonts.*
> **⚠️ Android and iOS support variable fonts in SDK 58 and later. On earlier versions, use static font files.**"*
> — <https://docs.expo.dev/develop/user-interface/fonts#variable-fonts>

And: *"On React Native 0.88 (Expo SDK 58) and later, you can also set any axis directly on a component with the `fontVariationSettings` style prop."* — you are on **RN 0.86.3**, so **`fontVariationSettings` does not exist in your RN**. Confirmed: `fontVariant` is the only variation-related prop in `StyleSheetTypes.d.ts` for 0.86.3.

**Ship static OTF/TTF cuts.** OTF is preferred over TTF where both exist (*"The .otf files are smaller than the .ttf files. Sometimes, OTF also renders slightly better"*). Supported formats per platform:

| Format | Android | iOS | Web |
| --- | --- | --- | --- |
| otf | ✅ | ✅ | ✅ |
| ttf | ✅ | ✅ | ✅ |
| woff / woff2 | ❌ | ✅ | ✅ |
| dfont | ✅ | ❌ | ❌ |
| eot / svg | ❌ | ❌ | ✅ |

Anything else needs a Metro `assetExts` customisation, and *"rendering a font format that a platform doesn't support may cause your app to crash."*

### 12.2 Two ways to register the font

**(a) `expo-font` config plugin — recommended for Android + iOS.** Fonts are embedded in the native binary, available on first frame, identical on every device. Requires a development build (does not work in Expo Go). Your `app.json` already has `"expo-font"` in `plugins` (as a bare string); upgrade it to the tuple form:

```json
["expo-font", {
  "fonts": ["./assets/fonts/FiraSans-MediumItalic.ttf"],
  "android": {
    "fonts": [
      { "fontFamily": "FiraSans",
        "fontDefinitions": [
          { "path": "./assets/fonts/FiraSans-Regular.otf",  "weight": 400 },
          { "path": "./assets/fonts/FiraSans-Medium.otf",   "weight": 500 },
          { "path": "./assets/fonts/FiraSans-SemiBold.otf", "weight": 600 },
          { "path": "./assets/fonts/FiraSans-Bold.otf",     "weight": 700 }
        ] }
    ]
  },
  "ios": { "fonts": [
    "./assets/fonts/FiraSans-Regular.otf",
    "./assets/fonts/FiraSans-Medium.otf",
    "./assets/fonts/FiraSans-SemiBold.otf",
    "./assets/fonts/FiraSans-Bold.otf"
  ] }
}]
```
Configurable properties (`<https://docs.expo.dev/versions/latest/sdk/font>`): `fonts` (default `[]`), `android` (default `{}`, supports the `fontDefinitions` object syntax for XML font resources with a custom family name), `ios` (default `{}`, array of paths).

> **On Android, if you give only file paths, the file name (without extension) becomes the family name.** On iOS the family name is read from the font file itself. **Name your files after their PostScript name** (e.g. `Inter-Black.otf` → family `Inter-Black`) so both platforms agree. Use `Font.getLoadedFonts()` to debug.

> **Every `fontDefinitions` entry needs a `weight` + `style` pair that no other entry in the same family uses**, because Android resolves a family by that pair. Declare `weight` and `style` on every face — web needs both to generate correct `@font-face` rules.

**(b) `useFonts` hook at runtime** — works on Android, iOS, **web**, and in Expo Go. **In SDK 57 the hook only accepts a map** (verified from `Font.types.d.ts`: `type UseFontHook = (map: string | Record<string, FontSource>) => [boolean, Error | null]`). The multi-face array form (`[{ fontFamily, fontDefinitions: [...] }]`) is **SDK 58+** — do not use it.

```tsx
// src/app/_layout.tsx
SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const [loaded, error] = useFonts({
    'FiraSans-Regular':  require('../../assets/fonts/FiraSans-Regular.otf'),
    'FiraSans-Bold':     require('../../assets/fonts/FiraSans-Bold.otf'),
  });
  useEffect(() => { if (loaded || error) SplashScreen.hideAsync(); }, [loaded, error]);
  if (!loaded && !error) return null;
  return <Stack />;
}
```
Then `<Text style={{ fontFamily: 'FiraSans-Bold' }}>`. Note `useFonts` is **one-shot**: fonts are not reloaded when the map changes.

Full `expo-font` API (SDK 57): `useFonts`, `loadAsync(fontFamilyOrFontMap, source?)`, `getLoadedFonts(): string[]`, `isLoaded(fontFamily): boolean`, `isLoading(fontFamily): boolean`, `renderToImageAsync(glyphs, options?)` (Android + iOS), `FontDisplay` enum (`'auto' | 'swap' | 'block' | 'fallback'`), `FontResource` (`{ uri?, display?, default?, testString? }`).

**Recommendation:** do **both** — config-plugin for the static native embedding (bulletproof first paint), `useFonts` is unnecessary then. If you want one `@expo-google-fonts/*` package, the plugin path is `"fonts": ["node_modules/@expo-google-fonts/inter/900Black/Inter_900Black.ttf"]` and you must `Platform.select` the family name (`'Inter_900Black'` on Android, `'Inter-Black'` on iOS).

### 12.3 Tabular numerals — `fontVariant: ['tabular-nums']` works on both platforms

This is the answer, and the docs under-sell it.

- **TypeScript:** `fontVariant?: FontVariant[] | undefined` is declared on `TextStyleIOS` in `StyleSheetTypes.d.ts`, and `TextStyle extends TextStyleIOS` — so it type-checks in any `TextStyle`. The `FontVariant` union includes `'tabular-nums'` (plus `small-caps`, `oldstyle-nums`, `lining-nums`, `proportional-nums`, and the `ss01`–`ss20` stylistic set).
- **Runtime on iOS:** `Libraries/Text/RCTTextAttributes.mm` and `RCTBaseTextViewManager.mm` implement it.
- **Runtime on Android (the surprise):** `ReactAndroid/.../views/text/ReactTypefaceUtils.kt` has
  ```kotlin
  "small-caps" -> features.add("'smcp'")
  "oldstyle-nums" -> features.add("'onum'")
  "lining-nums" -> features.add("'lnum'")
  "tabular-nums" -> features.add("'tnum'")   // ← this one
  "proportional-nums" -> features.add("'pnum'")
  ```
  wired into `TextAttributeProps.setFontVariant()` → `fontFeatureSettings` → the Android Paint. **It is implemented on Android in RN 0.86.3.** (This contradicts the iOS-only placement of the type, and the RN docs page carries no platform badge for `fontVariant` at all — the docs are simply silent.)
- **Web:** `processFontVariant.js` + `StyleSheetTypes.js` accept `FontVariant[] | string` and pass it through to CSS `font-variant`.

**No custom font is required** for the system font: iOS SF Pro and Android Roboto both ship tabular figures. Do this:
```tsx
<Text style={{ fontVariant: ['tabular-nums'] }}>{amount}</Text>
```
Two caveats:
1. **The resolved font must have a `tnum` feature.** If you load a custom font whose digits are already monospaced, you're fine; if it lacks `tnum`, the prop is a no-op. SF Pro / Roboto / Inter / Roboto Flex all have it.
2. If you ever need *proportional* digits in one place, add `'proportional-nums'` in the same array.

For a money/usage column, `fontVariant: ['tabular-nums']` plus right-alignment is the whole job. It is also the right thing for the tabular "date · model · tokens" list rows.

---

## 13. Concrete recommendations for this build

### 13.1 Do now (no new dependencies)

1. Add `"types": ["jest"]` to `tsconfig.json`.
2. Add `"@react-native/jest-preset": "0.86.3"` to `devDependencies`.
3. Make `transformIgnorePatterns` pnpm-linker-proof (§8.4).
4. Delete `getAllKeysAsync` from the `jest-secure-store` mock in `jest.setup.ts` (§7.3).
5. Every test: `await render(...)` / `await renderRouter(...)`; assert on the render result, never `expect(screen).toHavePathname()`; avoid `testRouter.*` (§8.3).
6. Delete the no-op `"newArchEnabled": true` from `app.json` (§1.5).
7. Wrap the tabs layout in `<ThemeProvider value={DarkTheme}>` from `expo-router` — fixes the iOS 26 white flash and the Liquid Glass header flicker (§1.5).
8. Ship the tab bar as `NativeTabs` with 5 tabs max, `iconColor={{ default, selected }}`, `disableTransparentOnScrollEdge` on the list tabs, `tabBarRespectsIMEInsets` if you have any text input on an Android tab, and a `_layout.web.tsx` using `expo-router/ui` headless tabs.
9. Use `Stack.Protected` for the authenticated area (no `redirectTo` in SDK 57), `+not-found.tsx` exporting `Unmatched`, and `Stack.Protected` nesting for the key-vault gate.
10. `fontVariant: ['tabular-nums']` on every numeric column.

### 13.2 Add (copy-pasteable)

```jsonc
// package.json — dependencies
"@expo/ui": "~57.0.20",                                   // native Chart, Gauge, DatePicker, DateTimePicker, PullToRefreshBox
"@react-native-community/datetimepicker": "9.1.0",          // npx expo install (SDK 57 bundled version)
"@react-native-async-storage/async-storage": "2.2.0",       // down from 3.1.1
"react-native-svg": "15.15.4",                            // down from 15.15.5

// package.json — devDependencies
"@react-native/jest-preset": "0.86.3",
"jest": "~29.7.0",
"@types/jest": "^29.5.14",
```

Optional, if you need a real outlined/filled icon pair on Android tab bars:
```jsonc
"@react-native-vector-icons/material-design-icons": "^12.x",
"@react-native-vector-icons/get-image": "^2.x"
```

### 13.3 Do not do

- Do not import `expo-router/native-tabs` (SDK 58+). Use `expo-router/unstable-native-tabs`.
- Do not use `Stack.Group` (removed).
- Do not use `Stack.Protected`'s `redirectTo` (SDK 58+).
- Do not use the array form of `useFonts` / `FontFamilyDefinition` (SDK 58+).
- Do not use `fontVariationSettings` (needs RN 0.88 / SDK 58) or a variable font on native (SDK 58+).
- Do not use the `glassEffectStyle` string-only form expecting an `opacity` fade, and never set `opacity: 0` on a `GlassView` or its ancestors.
- Do not use `BlurView` on Android without `BlurTargetView` + `blurMethod` — you get a translucent rectangle.
- Do not use `gear.fill` as an SF Symbol (it does not exist).
- Do not call `SecureStore.getAllKeysAsync` (it does not exist).
- Do not call `expect(screen).toHavePathname()` / `testRouter.*` under RNTL 14.

---

## 14. Source index

| Claim area | URL |
| --- | --- |
| Native tabs guide | <https://docs.expo.dev/router/advanced/native-tabs> |
| NativeTabs API reference | <https://docs.expo.dev/versions/latest/sdk/router/native-tabs> |
| Stack guide + header options | <https://docs.expo.dev/router/advanced/stack> |
| Drawer | <https://docs.expo.dev/router/advanced/drawer> |
| Protected routes | <https://docs.expo.dev/router/advanced/protected> |
| Error handling / not-found / SuspenseFallback | <https://docs.expo.dev/router/error-handling> |
| Typed routes | <https://docs.expo.dev/router/reference/typed-routes> |
| Redirects | <https://docs.expo.dev/router/reference/redirects> |
| Router settings (`anchor`) | <https://docs.expo.dev/router/advanced/router-settings> |
| Router testing (`renderRouter`, matchers) | <https://docs.expo.dev/router/reference/testing> |
| expo-router config plugin options | <https://docs.expo.dev/versions/latest/sdk/router> |
| Static rendering | <https://docs.expo.dev/router/web/static-rendering> |
| Async routes | <https://docs.expo.dev/router/web/async-routes> |
| Platform-specific modules | <https://docs.expo.dev/router/advanced/platform-specific-modules> |
| Unit testing with Jest | <https://docs.expo.dev/develop/unit-testing> |
| Fonts guide (variable fonts, config plugin, Google Fonts) | <https://docs.expo.dev/develop/user-interface/fonts> |
| expo-font API | <https://docs.expo.dev/versions/latest/sdk/font> |
| expo-glass-effect | <https://docs.expo.dev/versions/latest/sdk/glass-effect> |
| expo-blur | <https://docs.expo.dev/versions/latest/sdk/blur-view> |
| expo-symbols | <https://docs.expo.dev/versions/latest/sdk/symbols> |
| expo-secure-store | <https://docs.expo.dev/versions/latest/sdk/securestore> |
| react-native-svg (Expo) | <https://docs.expo.dev/versions/latest/sdk/svg> |
| react-native-svg (upstream) | <https://github.com/react-native-community/react-native-svg> |
| react-native-screens | <https://github.com/software-mansion/react-native-screens> |
| New Architecture (SDK 55+ mandatory) | <https://docs.expo.dev/workflow/new-architecture> |
| RN 0.86 text style props (`fontVariant`) | <https://reactnative.dev/docs/0.86/text-style-props> |
| RN 0.86 accessibility | <https://reactnative.dev/docs/0.86/accessibility> |
| @react-native-community/datetimepicker | <https://docs.expo.dev/versions/latest/sdk/date-time-picker> |
| @shopify/flash-list | <https://docs.expo.dev/versions/latest/sdk/flash-list> |
| SDK 57 bundled native module versions | <https://raw.githubusercontent.com/expo/expo/sdk-57/packages/expo/bundledNativeModules.json> |
| npm registry (`expo`, `expo-router`, `@expo/ui`, RNTL) | <https://registry.npmjs.org/> |
