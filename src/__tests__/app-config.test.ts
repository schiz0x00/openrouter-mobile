/**
 * Android permission posture in `app.json`.
 *
 * `expo-screen-capture`'s library manifest declares
 * `android.permission.READ_MEDIA_IMAGES` (minSdk 33 / maxSdk 33) for its
 * MediaStore-based screenshot detection on API 33, plus
 * `READ_EXTERNAL_STORAGE` on API 32 and below. The app never registers a
 * screenshot listener — it only calls `preventScreenCaptureAsync` /
 * `allowScreenCaptureAsync` (FLAG_SECURE), which need no permission — so
 * the media permission bought nothing while making the release manifest
 * request a dangerous-settings photo permission on Android 13: exactly the
 * line a Play data-safety review scrutinises and a user reasonably reads as
 * "this finance app wants my photos".
 *
 * `android.blockedPermissions` makes the config plugin emit
 * `tools:node="remove"` for the permission in the prebuilt manifest, which
 * strips it at merge time. These tests pin that the entry stays (and that
 * the neighbouring removals are not dropped in the meantime), because
 * nothing else in the suite would notice if it quietly fell out of
 * `app.json` — the failure only shows up in a merged release manifest.
 */

import appConfig from '../../app.json';

const blockedPermissions: readonly string[] = appConfig.expo.android.blockedPermissions;

test('blocks READ_MEDIA_IMAGES pulled in by expo-screen-capture', () => {
  expect(blockedPermissions).toContain('android.permission.READ_MEDIA_IMAGES');
});

test('keeps the other blocked permissions', () => {
  expect(blockedPermissions).toContain('android.permission.SYSTEM_ALERT_WINDOW');
  expect(blockedPermissions).toContain('android.permission.READ_EXTERNAL_STORAGE');
  expect(blockedPermissions).toContain('android.permission.WRITE_EXTERNAL_STORAGE');
});

test('does not block DETECT_SCREEN_CAPTURE', () => {
  // Deliberately left alone: the non-dangerous API 34+ permission backing
  // the modern ScreenCaptureCallback. Blocking it is unnecessary churn,
  // and pinning its absence records that the omission is a decision.
  expect(blockedPermissions).not.toContain('android.permission.DETECT_SCREEN_CAPTURE');
});

test('blockedPermissions has no duplicates', () => {
  expect(new Set(blockedPermissions).size).toBe(blockedPermissions.length);
});

// The custom scheme is bundle-scoped (`ai.openrouter.mobile`, the same string
// as the bundle/package ids), not the bare brand name — any app could claim
// `openrouter://`, and iOS hands a contested scheme to one claimant with no
// chooser. A bundle-scoped string only lowers the collision odds; it does
// not prove ownership (any string scheme remains claimable). The durable
// fix is universal links on a controlled domain; until that exists this pin
// keeps the weak-but-free pre-release rename from quietly reverting.
test('deep-link scheme is the bundle-scoped id, not the bare brand name', () => {
  expect(appConfig.expo.scheme).toBe('ai.openrouter.mobile');
  expect(appConfig.expo.scheme).toBe(appConfig.expo.ios.bundleIdentifier);
  expect(appConfig.expo.scheme).toBe(appConfig.expo.android.package);
});
