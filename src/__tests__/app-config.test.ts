/**
 * Android permission posture in `app.json`. `expo-screen-capture` pulls in
 * READ_MEDIA_IMAGES, which the app never needs (FLAG_SECURE needs no
 * permission), so it stays in `blockedPermissions` — nothing else would
 * notice if it fell out until a merged release manifest.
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
  // Left alone deliberately: non-dangerous API 34+ ScreenCaptureCallback permission.
  expect(blockedPermissions).not.toContain('android.permission.DETECT_SCREEN_CAPTURE');
});

test('blockedPermissions has no duplicates', () => {
  expect(new Set(blockedPermissions).size).toBe(blockedPermissions.length);
});

// Bundle-scoped scheme (not bare `openrouter://`, which any app could claim).
test('deep-link scheme is the bundle-scoped id, not the bare brand name', () => {
  expect(appConfig.expo.scheme).toBe('github.schiz0x00.openrouter');
  expect(appConfig.expo.scheme).toBe(appConfig.expo.ios.bundleIdentifier);
  expect(appConfig.expo.scheme).toBe(appConfig.expo.android.package);
});
