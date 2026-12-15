import { ApiError } from './errors';

/**
 * Whether a string is well-formed UTF-16 (no unpaired surrogates). A lone
 * surrogate passes character-class checks, then throws `URIError` on the
 * first percent-encode. Uses `String.prototype.isWellFormed` (ES2024) where
 * available, with a surrogate-pair scan as the fallback for older Hermes.
 */
function isWellFormedString(value: string): boolean {
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === 'function') return candidate.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a model id (or a provider routing tag, same shape) is safe to
 * fetch with, echo, copy and build URLs from: a bounded plain identifier —
 * no whitespace/control/format chars, lone surrogates, `\`/`%`/`#`/`?`, or
 * empty/dot segments. The one shared validity check: `encodeModelId`
 * enforces it before any request is built.
 */
export function isSafeIdentifier(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (!isWellFormedString(value)) return false;
  // Zero-width/format ranges (U+200B–U+200F, U+2060–U+206F) and BiDi marks:
  // invisible characters must not ride through any surface sharing this check.
  if (/[\s\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\\%#?]/.test(value))
    return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Encodes a model id segment-wise so `/` separators survive. Validity is
 * `isSafeIdentifier`: rejecting empty/dot segments and `%` stops `..`
 * traversal out of `/model` (WHATWG parsers treat `%2E%2E` as a dot segment,
 * so escaping alone would not help).
 */
export function encodeModelId(modelId: string): string {
  if (!isSafeIdentifier(modelId)) {
    throw new ApiError({ kind: 'bad_request', message: 'That model id is not valid.' });
  }
  try {
    return modelId
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/');
  } catch {
    // A raw `URIError: URI malformed` must not escape past the documented
    // bad-request ApiError callers already handle.
    throw new ApiError({ kind: 'bad_request', message: 'That model id is not valid.' });
  }
}
