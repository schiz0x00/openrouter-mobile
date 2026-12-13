/**
 * Marks every `expo-clipboard` text write as sensitive on Android 13+,
 * suppressing the system clipboard-preview flash of copied content.
 *
 * WHY THIS PLUGIN EXISTS
 *
 * Copying a freshly minted API key is the one sanctioned exit for the secret
 * (`src/app/(tabs)/keys.tsx`). On Android 12+ the system shows a clipboard
 * preview toast containing the copied text — for a key, that is the raw
 * secret flashed on screen, screenshots and all. Android 13 (API 33) lets an
 * app suppress the preview by putting
 * `ClipDescription.EXTRA_IS_SENSITIVE` (`"android.content.extra.IS_SENSITIVE"`)
 * = `true` into the `PersistableBundle` carried by the clip description; the
 * system then redacts the preview instead of rendering the content.
 *
 * The pinned `expo-clipboard` (~57.0.2) exposes no such option: its
 * `SetStringOptions` has no sensitive flag, and `ClipboardModule.kt` builds
 * the clip from `inputFormat` alone before calling `setPrimaryClip`. There is
 * no JS-side switch to flip, and passing one anyway would be the worst kind
 * of fiction — a key the platform silently ignores while the UI implies a
 * protection it does not have. (`keys.tsx` says so in its copy-disclosure
 * comment and keeps disclosing the possible preview.)
 *
 * `patch-package` would be the usual tool for this, but it is not installed
 * and adding it ad hoc for one hunk is not justified. An Expo config plugin
 * is the mechanism this project already uses for build-time native edits
 * (`withPrivacyManifest`), so the patch ships as one: this dangerous mod
 * rewrites exactly one function in the installed `ClipboardModule.kt` during
 * `expo prebuild` (the same prebuild EAS runs before every cloud build).
 *
 * WHY THE PLUGIN HAS TWO HALVES — THE SOURCE PATCH ALONE IS INERT
 *
 * Verifying the first version of this plugin under a real prebuild exposed
 * the trap: on Expo SDK 57, Gradle never compiles `ClipboardModule.kt`.
 * `expo-clipboard`'s module config declares a Maven `publication` against
 * its shipped `local-maven-repo`, and the autolinking settings plugin
 * (`SettingsManager.configurePublication` / `link` in
 * `expo-modules-autolinking`) then resolves the prebuilt AAR
 * (`host.exp.exponent:expo.modules.clipboard:57.0.2`) instead of including
 * the source project — unless a `buildFromSource` regex from
 * `package.json`'s `expo.autolinking` matches the project name
 * (`expo-clipboard`, confirmed via `expo-modules-autolinking resolve` and
 * the app's Gradle dependency tree). Patching the `.kt` file while the AAR
 * still ships would be the precise failure this app refuses elsewhere: a
 * protection the code claims and the binary does not have.
 *
 * So the dangerous mod does both halves, idempotently:
 *
 *   1. patches `setStringAsync` in the installed source (below), and
 *   2. ensures `expo.autolinking.buildFromSource` in `package.json`
 *      contains `expo-clipboard`, forcing autolinking to build that one
 *      small module from the patched source instead of the shipped AAR.
 *
 * Half 2 mutates `package.json` during prebuild by design. Seeing the
 * `expo.autolinking` key appear in your working tree after a prebuild is
 * this plugin working, not corruption — and whether or not it gets
 * committed, the next prebuild re-asserts it. The merge preserves every
 * existing key and value; an unexpected shape (e.g. a non-array
 * `buildFromSource` someone else set) fails the prebuild loudly instead of
 * being clobbered.
 *
 * One consequence to know: a fresh `pnpm install` wipes the patched `.kt`
 * from `node_modules`, and only prebuild re-applies it. EAS always
 * prebuilds after installing, so cloud builds are covered; locally, run
 * `expo prebuild` (or `expo run:android`, which prebuilds) after reinstalling
 * rather than invoking Gradle directly against a stale `android/`.
 *
 * SCOPE, DELIBERATE AND MODULE-WIDE
 *
 * The patch sits inside `setStringAsync`, so it applies to every text copy
 * the app makes, not just keys: generation ids, a share summary, a formatted
 * amount. Those lose only the preview toast — pasting is unaffected — and
 * every clipboard write in this app is a credential or an identifier pasted
 * somewhere else by hand, so "no preview, ever" is the right default for a
 * single-purpose dashboard. `setImageAsync` is untouched: the app never
 * copies an image, and a key is text.
 *
 * UNTIL A NATIVE BUILD WITH THIS PATCH SHIPS, NOTHING CHANGES FOR USERS. A
 * config plugin only takes effect at prebuild; an OTA JS update cannot apply
 * it, and this file existing is not evidence any installed build has the
 * flag. The preview disclosure in `keys.tsx` therefore stays until a shipped
 * native build is verified to carry it — removing the disclosure because the
 * plugin exists would be implying a protection users do not yet have.
 *
 * FAILURE POSTURE: LOUD, LIKE `withPrivacyManifest`
 *
 * If a future `expo-clipboard` bump changes `setStringAsync` so the anchor
 * below is gone, the prebuild fails here rather than silently shipping a
 * clipboard that flashes keys again. The fix then is deliberate: check
 * whether upstream now sets the flag itself (the idempotence guard handles
 * that case by doing nothing) or re-anchor this patch — never delete the
 * plugin to make the build pass.
 */

const fs = require('fs');
const path = require('path');

const { withDangerousMod } = require('@expo/config-plugins');

/** Where the module under patch lives inside the installed package. */
const CLIPBOARD_MODULE_RELATIVE_PATH = path.join(
  'node_modules',
  'expo-clipboard',
  'android',
  'src',
  'main',
  'java',
  'expo',
  'modules',
  'clipboard',
  'ClipboardModule.kt'
);

/**
 * The `buildFromSource` pattern for half 2 (see the header). It is matched
 * as a full-string regex against the autolinking project name, which
 * `convertPackageToProjectName` derives by collapsing runs of non-word
 * characters — for the `expo-clipboard` package that is the package name
 * itself, so the literal string is the exact full match.
 */
const BUILD_FROM_SOURCE_PATTERN = 'expo-clipboard';

/**
 * The exact tail of `setStringAsync` in `expo-clipboard` ~57.0.2. It is the
 * anchor because it is unique to that function — the image path also calls
 * `setPrimaryClip(clip)` but never returns `true` immediately after it — so
 * the patch cannot land in the wrong function without the count check
 * failing loudly first.
 */
const SET_STRING_ANCHOR =
  '      clipboardManager.setPrimaryClip(clip)\n      return@AsyncFunction true';

/**
 * The sensitive-extras block inserted at the anchor. API 33 is the first
 * release whose `ClipDescription` carries `EXTRA_IS_SENSITIVE` and
 * `getExtras`/`setExtras(PersistableBundle)` (verified against the API 36
 * `android.jar` stubs this project compiles against); below it the preview
 * exists and there is no flag to set, so the guard is the whole behaviour on
 * older devices. `clip` is the freshly built `ClipData` from either the
 * plain-text or HTML branch above, so one insertion covers both formats.
 * Mutating `clip.description` is the documented shape: `ClipData` exposes
 * only `getDescription()`, and the extras live on the description.
 */
const SENSITIVE_EXTRAS_BLOCK = [
  '      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {',
  '        val sensitiveExtras = PersistableBundle()',
  '        sensitiveExtras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)',
  '        clip.description.extras = sensitiveExtras',
  '      }',
  SET_STRING_ANCHOR,
].join('\n');

const BUILD_IMPORT = 'import android.os.Build';
const PERSISTABLE_BUNDLE_IMPORT = 'import android.os.PersistableBundle';

/**
 * Applies the patch to `ClipboardModule.kt` source text. Pure, so the unit
 * test can exercise the exact transform prebuild runs without touching
 * `node_modules`.
 *
 * Idempotent by design: prebuild can run over an already-patched install
 * (local `android/` reuse, a second `expo prebuild --clean` in the same
 * checkout), and re-running must be a no-op rather than a duplicate import
 * or a second extras block. A source that already mentions
 * `EXTRA_IS_SENSITIVE` — ours from a previous run, or upstream's if a future
 * release sets the flag itself — is returned untouched.
 *
 * Throws when the anchor or the import it depends on cannot be found: a
 * patch that quietly did nothing is a shipped regression wearing a fix's
 * clothes (see the failure posture above).
 */
function patchClipboardModuleSource(source) {
  if (source.includes('EXTRA_IS_SENSITIVE')) {
    return source;
  }

  const anchorCount = source.split(SET_STRING_ANCHOR).length - 1;
  if (anchorCount !== 1) {
    throw new Error(
      'withClipboardSensitive: expected exactly one `setStringAsync` anchor ' +
        `(${anchorCount} found) in ClipboardModule.kt. The installed ` +
        'expo-clipboard version has drifted from the shape this patch was ' +
        'written against. Update the anchor deliberately — check whether ' +
        'upstream now sets EXTRA_IS_SENSITIVE itself — rather than deleting ' +
        'this plugin to make the build pass.'
    );
  }
  if (!source.includes(BUILD_IMPORT)) {
    throw new Error(
      'withClipboardSensitive: ClipboardModule.kt has no `import android.os.Build` ' +
        'to anchor the PersistableBundle import on. The installed ' +
        'expo-clipboard version has drifted; update this plugin deliberately.'
    );
  }

  let patched = source.replace(SET_STRING_ANCHOR, SENSITIVE_EXTRAS_BLOCK);
  if (!patched.includes(PERSISTABLE_BUNDLE_IMPORT)) {
    patched = patched.replace(BUILD_IMPORT, `${BUILD_IMPORT}\n${PERSISTABLE_BUNDLE_IMPORT}`);
  }
  return patched;
}

/**
 * Half 2 as a pure transform: ensures `expo.autolinking.buildFromSource`
 * in `package.json` text contains `expo-clipboard`, so autolinking builds
 * the module from the patched source instead of resolving its shipped
 * AAR (see the header for why the source patch alone would be inert).
 *
 * Idempotent and merge-preserving: a file that already lists the pattern
 * is returned byte-for-byte, so re-running prebuild causes no formatting
 * churn, and every other key — including a `buildFromSource` list someone
 * else maintains — is kept. Throws on invalid JSON or an unexpected shape
 * rather than guessing: silently overwriting another tool's autolinking
 * config to make this patch fit would trade one invisible failure for
 * another.
 */
function ensureBuildFromSourceInPackageJson(packageJsonText) {
  let pkg;
  try {
    pkg = JSON.parse(packageJsonText);
  } catch (err) {
    throw new Error(
      'withClipboardSensitive: package.json is not valid JSON, so the ' +
        'buildFromSource entry cannot be ensured safely. Fix package.json; ' +
        `refusing to guess. (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new Error(
      'withClipboardSensitive: package.json root is not an object, so the ' +
        'buildFromSource entry cannot be ensured safely. Refusing to guess.'
    );
  }

  const expo = pkg.expo ?? {};
  if (expo === null || typeof expo !== 'object' || Array.isArray(expo)) {
    throw new Error(
      'withClipboardSensitive: package.json `expo` key is not an object, so ' +
        'the buildFromSource entry cannot be ensured without overwriting ' +
        "someone else's config. Update this plugin deliberately."
    );
  }
  const autolinking = expo.autolinking ?? {};
  if (autolinking === null || typeof autolinking !== 'object' || Array.isArray(autolinking)) {
    throw new Error(
      'withClipboardSensitive: package.json `expo.autolinking` is not an ' +
        'object, so the buildFromSource entry cannot be ensured without ' +
        "overwriting someone else's config. Update this plugin deliberately."
    );
  }

  const existing = autolinking.buildFromSource;
  if (existing !== undefined && !Array.isArray(existing)) {
    throw new Error(
      'withClipboardSensitive: package.json `expo.autolinking.buildFromSource` ' +
        'exists but is not an array. Refusing to overwrite it; reconcile ' +
        'the shapes deliberately.'
    );
  }
  if (Array.isArray(existing) && existing.includes(BUILD_FROM_SOURCE_PATTERN)) {
    return packageJsonText;
  }

  autolinking.buildFromSource = [...(existing ?? []), BUILD_FROM_SOURCE_PATTERN];
  expo.autolinking = autolinking;
  pkg.expo = expo;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/**
 * Candidate locations, in the order prebuild shapes can present them: an
 * app-root `projectRoot` (local runs), an `android/`-relative one (the
 * dangerous mod's `modRequest.projectRoot`), and the process cwd as the
 * final fallback EAS shells out from.
 */
function candidatesFor(modConfig, relativePath) {
  const projectRoot = modConfig.modRequest?.projectRoot;
  const internalRoot = modConfig._internal?.projectRoot;
  const candidates = [
    internalRoot && path.join(internalRoot, relativePath),
    projectRoot && path.join(projectRoot, relativePath),
    projectRoot && path.join(projectRoot, '..', relativePath),
    path.join(process.cwd(), relativePath),
  ].filter(Boolean);
  return [...new Set(candidates)];
}

function findFirstExisting(modConfig, relativePath, what) {
  const candidates = candidatesFor(modConfig, relativePath);
  const target = candidates.find((candidate) => fs.existsSync(candidate));
  if (!target) {
    throw new Error(
      `withClipboardSensitive: could not find ${what} at any of:\n  ${candidates.join('\n  ')}\n` +
        'The clipboard patch cannot be fully applied, so a build would ship ' +
        'without the sensitive flag while looking patched. Install ' +
        'dependencies before prebuild (EAS does), or fix the paths in ' +
        'this plugin deliberately.'
    );
  }
  return target;
}

module.exports = function withClipboardSensitive(config) {
  return withDangerousMod(config, [
    'android',
    async (modConfig) => {
      // Half 1: patch the source the build is about to compile.
      const target = findFirstExisting(
        modConfig,
        CLIPBOARD_MODULE_RELATIVE_PATH,
        'the installed expo-clipboard module'
      );
      const source = fs.readFileSync(target, 'utf8');
      const patched = patchClipboardModuleSource(source);
      if (patched !== source) {
        // Write to a sibling temp file and rename over the target. pnpm
        // hardlinks store files into `node_modules`, so an in-place write
        // would mutate the shared store entry; the rename severs the link
        // and leaves the store (and every other checkout) untouched.
        const tmp = `${target}.withClipboardSensitive.tmp`;
        fs.writeFileSync(tmp, patched);
        fs.renameSync(tmp, target);
      }

      // Half 2: make autolinking compile that source instead of resolving
      // the shipped AAR. Without this the patch above never reaches a binary.
      const packageJsonPath = findFirstExisting(modConfig, 'package.json', 'package.json');
      const packageJsonText = fs.readFileSync(packageJsonPath, 'utf8');
      const ensured = ensureBuildFromSourceInPackageJson(packageJsonText);
      if (ensured !== packageJsonText) {
        fs.writeFileSync(packageJsonPath, ensured);
      }

      return modConfig;
    },
  ]);
};

// Exported for the unit test, which exercises the exact transforms above
// against fixtures in the pinned shapes and against the installed source as
// a drift alarm. Prebuild ignores these properties.
module.exports.patchClipboardModuleSource = patchClipboardModuleSource;
module.exports.ensureBuildFromSourceInPackageJson = ensureBuildFromSourceInPackageJson;
module.exports.CLIPBOARD_MODULE_RELATIVE_PATH = CLIPBOARD_MODULE_RELATIVE_PATH;
module.exports.BUILD_FROM_SOURCE_PATTERN = BUILD_FROM_SOURCE_PATTERN;
