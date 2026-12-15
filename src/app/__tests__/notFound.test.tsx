/**
 * 404 screen: copy names the broken/moved-link cause (not the credential),
 * and the one action dismisses to the existing Overview (warm stack) or
 * replaces itself with it (cold start) — never pushes a second tabs.
 */

import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import NotFoundScreen from '../+not-found';
import { renderScreen, routerMock, waitFor } from '../../testing/screen';

/** Shared stub lacks `dismissTo`; install a spy on the shared routerMock here. */
const dismissToMock: jest.Mock = ((routerMock as unknown as { dismissTo?: jest.Mock }).dismissTo ??=
  jest.fn());

/** The router stub's `canGoBack` is a jest.fn behind the real router's types. */
function setCanGoBack(value: boolean): void {
  (routerMock.canGoBack as jest.Mock).mockReturnValue(value);
}

beforeEach(() => {
  // clearAllMocks does not restore mockReturnValue; restate the default.
  setCanGoBack(true);
  dismissToMock.mockClear();
  (routerMock.replace as jest.Mock).mockClear();
});

describe('the not-found screen', () => {
  it('names the likely cause rather than only declaring 404', async () => {
    const result = await renderScreen(<NotFoundScreen />);

    await waitFor(() => expect(result.getByText('That screen does not exist')).toBeTruthy());
    expect(result.getByText(/link may be broken, or the page may have moved/)).toBeTruthy();
    // Copy must not blame key visibility for an unmatched path.
    expect(result.queryByText(/credential/)).toBeNull();
    expect(result.queryByText(/check the id and try again/)).toBeNull();
    expect(result.getByText(/it may have expired — Overview is the way back/)).toBeTruthy();
  });

  it('centres the 404 eyebrow and does not double-gutter the block', async () => {
    const result = await renderScreen(<NotFoundScreen />);
    await waitFor(() => expect(result.getByText('That screen does not exist')).toBeTruthy());

    // Eyebrow shares the centred composition.
    const eyebrowStyle = StyleSheet.flatten(result.getByText('404').props.style as never) as Record<
      string,
      unknown
    >;
    expect(eyebrowStyle.textAlign).toBe('center');

    // Screen supplies the gutter; the 640 block has no horizontal padding.
    const eyebrow = result.getByText('404') as unknown as { parent: unknown };
    let blockStyle: Record<string, unknown> | undefined;
    let current = eyebrow.parent as { props: Record<string, unknown>; parent: unknown } | null;
    while (current) {
      const flat = StyleSheet.flatten(current.props.style as never) as
        Record<string, unknown> | undefined;
      if (flat && flat.maxWidth === 640) {
        blockStyle = flat;
        break;
      }
      current = current.parent as typeof current;
    }
    expect(blockStyle).toBeTruthy();
    expect(blockStyle?.paddingHorizontal).toBeUndefined();
  });

  it('re-arms the latch after the failsafe when navigation never unmounts', async () => {
    // Latch must re-arm after the failsafe or the CTA silently dies.
    // Real timers: fake clocks leak into later waitFor polls.
    setCanGoBack(true);
    const result = await renderScreen(<NotFoundScreen />);
    const action = await waitFor(() => result.getByText('Back to Overview'));

    await fireEvent.press(action);
    await fireEvent.press(action);
    expect(dismissToMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1600));
    });
    await fireEvent.press(action);
    expect(dismissToMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a fast double-tap instead of queueing a second navigation', async () => {
    // A fast second tap must not re-evaluate into the replace branch.
    setCanGoBack(true);
    const result = await renderScreen(<NotFoundScreen />);

    const action = await waitFor(() => result.getByText('Back to Overview'));
    await fireEvent.press(action);
    await fireEvent.press(action);

    expect(dismissToMock).toHaveBeenCalledTimes(1);
    expect(routerMock.replace).not.toHaveBeenCalled();
  });

  it('sends the user back to the Overview tab', async () => {
    // Warm stack: dismissTo the existing Overview (push/replace would loop Back).
    setCanGoBack(true);
    const result = await renderScreen(<NotFoundScreen />);

    const action = await waitFor(() => result.getByText('Back to Overview'));
    await fireEvent.press(action);

    expect(dismissToMock).toHaveBeenCalledTimes(1);
    expect(dismissToMock).toHaveBeenCalledWith('/');
    expect(routerMock.push).not.toHaveBeenCalled();
    expect(routerMock.replace).not.toHaveBeenCalled();
  });

  it('replaces itself with Overview on a cold start with no history below', async () => {
    setCanGoBack(false);
    const result = await renderScreen(<NotFoundScreen />);

    const action = await waitFor(() => result.getByText('Back to Overview'));
    await fireEvent.press(action);

    // Cold start: no '/' below, so replace (Back then exits, not 404).
    expect(routerMock.replace).toHaveBeenCalledTimes(1);
    expect(routerMock.replace).toHaveBeenCalledWith('/');
    expect(dismissToMock).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});
