/**
 * Drift guard for `plugins/withClipboardSensitive`, which patches the
 * installed `expo-clipboard` Android module at prebuild so text copies carry
 * `EXTRA_IS_SENSITIVE` on API 33+ (the pinned library has no JS option).
 * These tests fail loudly if the library reshapes `setStringAsync`, if the
 * patch stops applying, or if the plugin stops being registered in
 * `app.json` — any of which would silently restore the clipboard preview
 * flash for copied keys.
 */

import appConfig from '../../app.json';
import withClipboardSensitive from '../../plugins/withClipboardSensitive';

// Jest's Node environment has `fs`/`__dirname`/`require`, but the app
// tsconfig restricts `types` to `jest`; declare the narrow shapes used here.
declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: string) => string;
};

// The pinned module's `setStringAsync` shape. If expo-clipboard changes this
// function, the real-source test below fails against the installed file.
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
    const extrasAt = patched.indexOf('clip.description.extras = sensitiveExtras');
    const setStringClipAt = patched.indexOf('return@AsyncFunction true');
    expect(extrasAt).toBeGreaterThan(-1);
    expect(extrasAt).toBeLessThan(setStringClipAt);
  });

  it('leaves the image path untouched', () => {
    const patched = patch(PINNED_SOURCE);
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
