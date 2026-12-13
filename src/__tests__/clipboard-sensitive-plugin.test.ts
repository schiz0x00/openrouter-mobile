/**
 * `plugins/withClipboardSensitive` patches the installed `expo-clipboard`
 * Android module at prebuild so every text copy carries
 * `ClipDescription.EXTRA_IS_SENSITIVE` on API 33+, suppressing the Android
 * 12+ system clipboard-preview flash of a freshly copied key. The pinned
 * library (~57.0.2) has no JS option for this — `setStringAsync` builds the
 * clip from `inputFormat` alone — so the patch is the only mechanism, and
 * these tests are the drift alarm for it:
 *
 *   - the transform inserts the guarded extras block at the one
 *     `setStringAsync` anchor and leaves the image path alone;
 *   - the package.json transform forces autolinking to build the module
 *     from that patched source (SDK 57 otherwise resolves the shipped
 *     prebuilt AAR and the source patch never reaches a binary), without
 *     clobbering other config;
 *   - re-running prebuild over an already-patched install is a no-op;
 *   - a future library bump that reshapes `setStringAsync` fails loudly
 *     here, in a unit test, instead of silently shipping a clipboard that
 *     flashes keys again;
 *   - the real installed source still patches cleanly, and `app.json`
 *     still registers the plugin — a plugin nobody registers is a fix
 *     nobody ships, and the failure would only show up as a leaked key
 *     preview on a user's phone.
 *
 * What this file deliberately does NOT assert: that any shipped build has
 * the flag. The plugin only takes effect at native prebuild, so until a
 * native build carrying it is verified, the preview disclosure in
 * `keys.tsx` stays — the plugin existing is not the protection existing.
 */

import appConfig from '../../app.json';
import withClipboardSensitive from '../../plugins/withClipboardSensitive';

/**
 * This test runs in Jest's Node environment, where `fs`, `__dirname` and
 * `require` genuinely exist — but the app tsconfig restricts `types` to
 * `jest` (React Native code has no Node globals), so nothing declares them.
 * Rather than pull `@types/node` into the app typecheck for one drift-alarm
 * read, the two globals actually used are declared here with the narrow
 * shapes the assertions need.
 */
declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: string) => string;
};

/**
 * The pinned module's `setStringAsync` shape, copied by hand. If
 * expo-clipboard changes this function, the real-source test below fails
 * against the installed file; this fixture failing means the plugin itself
 * changed meaning, not that the library did.
 */
const PINNED_SOURCE = [
  'package expo.modules.clipboard',
  '',
  'import android.content.ClipDescription',
  'import android.os.Build',
  '',
  '    AsyncFunction("setStringAsync") { content: String, options: SetStringOptions ->',
  '      val clip = when (options.inputFormat) {',
  '        StringFormat.PLAIN -> ClipData.newPlainText(null, content)',
  '        StringFormat.HTML -> {',
  '          val plainText = plainTextFromHtml(content)',
  '          ClipData.newHtmlText(null, plainText, content)',
  '        }',
  '      }',
  '      clipboardManager.setPrimaryClip(clip)',
  '      return@AsyncFunction true',
  '    }',
  '',
  '    AsyncFunction("setImageAsync") Coroutine { imageData: String ->',
  '      try {',
  '        val clip = clipDataFromBase64Image(context, imageData, clipboardCacheDir)',
  '        clipboardManager.setPrimaryClip(clip)',
  '      } catch (err: Throwable) {',
  '        err.printStackTrace()',
  '      }',
  '    }',
  '',
].join('\n');

const patch = withClipboardSensitive.patchClipboardModuleSource;

describe('withClipboardSensitive patch', () => {
  it('marks setStringAsync clips sensitive on API 33+, before setPrimaryClip', () => {
    const patched = patch(PINNED_SOURCE);
    expect(patched).toContain('import android.os.PersistableBundle');
    expect(patched).toContain('if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {');
    expect(patched).toContain(
      'sensitiveExtras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)'
    );
    expect(patched).toContain('clip.description.extras = sensitiveExtras');
    // Insertion point: the extras block lands immediately before the
    // setStringAsync setPrimaryClip, inside the string function.
    const extrasAt = patched.indexOf('clip.description.extras = sensitiveExtras');
    const setStringClipAt = patched.indexOf('return@AsyncFunction true');
    expect(extrasAt).toBeGreaterThan(-1);
    expect(extrasAt).toBeLessThan(setStringClipAt);
  });

  it('leaves the image path untouched', () => {
    const patched = patch(PINNED_SOURCE);
    // Exactly one sensitive block, and the image function's setPrimaryClip
    // is not preceded by one.
    expect(patched.split('EXTRA_IS_SENSITIVE').length - 1).toBe(1);
    const imageAt = patched.indexOf('clipDataFromBase64Image');
    const extrasAt = patched.indexOf('clip.description.extras = sensitiveExtras');
    expect(extrasAt).toBeLessThan(imageAt);
  });

  it('is idempotent over an already-patched install', () => {
    const once = patch(PINNED_SOURCE);
    expect(patch(once)).toBe(once);
  });

  it('does nothing to a source that already sets the flag itself', () => {
    // Upstream fixing this natively must become a no-op here, not a double
    // patch — see the failure posture in the plugin header.
    const upstreamFixed = PINNED_SOURCE.replace(
      '      clipboardManager.setPrimaryClip(clip)\n      return@AsyncFunction true',
      '      clipboardManager.setPrimaryClip(clip.withSensitiveFlag())\n      return@AsyncFunction true\n      // EXTRA_IS_SENSITIVE handled above'
    );
    expect(patch(upstreamFixed)).toBe(upstreamFixed);
  });

  it('fails loudly when the library drifts from the anchored shape', () => {
    const drifted = PINNED_SOURCE.replace('return@AsyncFunction true', 'return@AsyncFunction ok');
    expect(() => patch(drifted)).toThrow(/withClipboardSensitive/);
    expect(() => patch('package expo.modules.clipboard\n')).toThrow(/exactly one/);
  });

  it('fails loudly when the Build import anchor is gone', () => {
    const noBuildImport = PINNED_SOURCE.replace('import android.os.Build\n', '');
    expect(() => patch(noBuildImport)).toThrow(/android\.os\.Build/);
  });
});

describe('ensureBuildFromSourceInPackageJson', () => {
  const ensure = withClipboardSensitive.ensureBuildFromSourceInPackageJson;

  const basePackageJson = JSON.stringify(
    {
      name: 'openrouter-mobile',
      scripts: { test: 'jest' },
      dependencies: { 'expo-clipboard': '~57.0.2' },
    },
    null,
    2
  );

  it('adds expo-clipboard to expo.autolinking.buildFromSource, preserving other keys', () => {
    const ensured = JSON.parse(ensure(`${basePackageJson}\n`)) as {
      name: string;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      expo: { autolinking: { buildFromSource: string[] } };
    };
    expect(ensured.expo.autolinking.buildFromSource).toEqual(['expo-clipboard']);
    expect(ensured.name).toBe('openrouter-mobile');
    expect(ensured.scripts).toEqual({ test: 'jest' });
    expect(ensured.dependencies).toEqual({ 'expo-clipboard': '~57.0.2' });
  });

  it('is idempotent byte-for-byte once the pattern is present', () => {
    const once = ensure(`${basePackageJson}\n`);
    expect(ensure(once)).toBe(once);
  });

  it('appends to an existing buildFromSource list instead of replacing it', () => {
    const withExisting = JSON.stringify(
      { name: 'x', expo: { autolinking: { buildFromSource: ['expo-image'] } } },
      null,
      2
    );
    const ensured = JSON.parse(ensure(withExisting)) as {
      expo: { autolinking: { buildFromSource: string[] } };
    };
    expect(ensured.expo.autolinking.buildFromSource).toEqual(['expo-image', 'expo-clipboard']);
  });

  it('fails loudly on invalid JSON or a non-array buildFromSource', () => {
    expect(() => ensure('{not json')).toThrow(/withClipboardSensitive/);
    const wrongShape = JSON.stringify({
      expo: { autolinking: { buildFromSource: 'expo-clipboard' } },
    });
    expect(() => ensure(wrongShape)).toThrow(/not an array/);
  });
});

describe('withClipboardSensitive registration and installed source', () => {
  it('is registered in app.json plugins', () => {
    expect(appConfig.expo.plugins).toContain('./plugins/withClipboardSensitive');
  });

  it('patches the actually-installed ClipboardModule.kt cleanly', () => {
    const installed = `${__dirname}/../../${withClipboardSensitive.CLIPBOARD_MODULE_RELATIVE_PATH}`;
    expect(fs.existsSync(installed)).toBe(true);
    const source = fs.readFileSync(installed, 'utf8');
    const patched = patch(source);
    expect(patched).toContain('ClipDescription.EXTRA_IS_SENSITIVE, true');
    expect(patched).toContain('clip.description.extras = sensitiveExtras');
  });
});
