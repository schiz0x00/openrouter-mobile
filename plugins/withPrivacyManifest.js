/**
 * Ships `assets/PrivacyInfo.xcprivacy` as the app-level privacy manifest.
 *
 * WHY THIS PLUGIN EXISTS
 *
 * The manifest on disk is carefully written, and on its own it does nothing.
 * Expo's continuous native generation copies into the iOS target only what the
 * app config references, so an unreferenced plist never reaches the built
 * `.app`. App Store Connect then fails validation with "Missing API
 * declaration" for the four required-reason categories this app and its static
 * pods actually use — a hard rejection, not a warning.
 *
 * The alternative was to duplicate the plist's contents into `app.json`. That
 * was rejected: two copies of a legal declaration drift, and the one that
 * ships is the one nobody edits.
 *
 * So the file on disk stays authoritative. This reads it and hands the parsed
 * object to Expo's own `withPrivacyInfo`, which does the copying, adds the
 * resource build-phase entry, and merges with any manifest the pods produced.
 * The two can never disagree.
 *
 * Note this is deliberately NOT also set under `expo.ios.privacyManifests`:
 * `mergePrivacyInfo` unions rather than overwrites, so a hand-written duplicate
 * would only add a second thing to keep in sync.
 */

const fs = require('fs');
const path = require('path');

const { IOSConfig } = require('@expo/config-plugins');
// `@expo/plist` is ESM-shaped: `require()` yields `{ default: { parse, build } }`
// on the version Expo SDK 57 resolves. Reach through the default, and fall
// back to the flat shape so a future export change fails loudly here rather
// than silently at validation time.
const plistModule = require('@expo/plist');
const plist = plistModule.default ?? plistModule;

module.exports = function withPrivacyManifest(config) {
  const projectRoot = config._internal?.projectRoot ?? process.cwd();
  const source = path.resolve(projectRoot, 'assets/PrivacyInfo.xcprivacy');

  if (!fs.existsSync(source)) {
    // Loud, not silent. A missing manifest is a submission rejection three
    // hours from now, and a build that quietly ships without it is worse.
    throw new Error(
      `withPrivacyManifest: ${source} is missing. The app-level privacy manifest is ` +
        'required for App Store submission; restore it or remove this plugin deliberately.'
    );
  }

  if (typeof plist.parse !== 'function') {
    throw new Error(
      'withPrivacyManifest: @expo/plist exposes no parse(). The app-level privacy ' +
        'manifest is required for App Store submission and cannot be skipped.'
    );
  }

  let parsed;
  try {
    parsed = plist.parse(fs.readFileSync(source, 'utf8'));
  } catch (err) {
    throw new Error(
      `withPrivacyManifest: ${source} is not a valid plist. Fix the file; a malformed ` +
        `manifest cannot be declared to Apple. (${err instanceof Error ? err.message : String(err)})`
    );
  }

  // `@expo/plist` returns null-prototype objects, and Expo's config serializer
  // walks the resolved app config calling `value.hasOwnProperty(...)` on
  // everything it finds. A null-prototype object has no such method, so
  // handing the parsed manifest straight through crashes every `expo` command
  // with `val.hasOwnProperty is not a function`. The round-trip below rebuilds
  // it with ordinary prototypes. It is lossless here because a privacy manifest
  // is pure data — dicts, arrays, strings, numbers and booleans.
  const manifest = JSON.parse(JSON.stringify(parsed));

  // Fail at prebuild, not at validation, if the manifest has lost a category.
  const categories = (manifest.NSPrivacyAccessedAPITypes ?? []).map(
    (entry) => entry.NSPrivacyAccessedAPIType
  );
  const REQUIRED = [
    'NSPrivacyAccessedAPICategoryFileTimestamp',
    'NSPrivacyAccessedAPICategorySystemBootTime',
    'NSPrivacyAccessedAPICategoryDiskSpace',
    'NSPrivacyAccessedAPICategoryUserDefaults',
  ];
  const missing = REQUIRED.filter((c) => !categories.includes(c));
  if (missing.length > 0) {
    throw new Error(
      `withPrivacyManifest: ${source} is missing required declarations for ` +
        `${missing.join(', ')}. These come from the hoisted dependency tree and must be ` +
        'repeated at the app level; Apple does not correctly parse the manifests that ' +
        'static CocoaPods dependencies ship.'
    );
  }

  config.ios = { ...config.ios, privacyManifests: manifest };
  return IOSConfig.PrivacyInfo.withPrivacyInfo(config);
};
