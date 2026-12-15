import { AccessibilityInfo, Platform, findNodeHandle } from 'react-native';

/**
 * Moves accessibility/DOM focus to a freshly mounted region: iOS
 * `setAccessibilityFocus` on the node (a plain View is a no-op there, so
 * callers pass accessible/header hosts or real inputs), web `.focus()`.
 * Best-effort only — test renderer / detached nodes are swallowed.
 */
export function focusAccessibilityNode(node: unknown): void {
  if (node == null) return;
  try {
    if (Platform.OS === 'ios') {
      const handle = findNodeHandle(node as never);
      const target = handle ?? node;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else if (Platform.OS === 'web') {
      const focusable = node as { focus?: () => void };
      focusable.focus?.();
    }
  } catch {
    // Test renderer / detached node: focus is best-effort only.
  }
}
