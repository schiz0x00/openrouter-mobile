/**
 * 404 — the screen expo-router routes an unmatched path to.
 *
 * It fires only for paths matching no route (a deleted model/key/request
 * still matches its dynamic route and is handled there), so its copy names
 * the broken/moved-link cause space — never the stored credential — and its
 * one action has to work: a dead end on a phone is a dead end.
 *
 * The action was `<Link href="/" asChild><Button …/></Link>`, the same pairing
 * as the Overview connect prompt — see the note there for why that press does
 * nothing in the web build. A screen whose entire content is one way out can
 * afford a test that says the way out goes somewhere.
 *
 * It must also not *push* Overview: that stacked the tabs screen on top of
 * this one, so hardware Back from Overview landed straight back on the 404
 * the user had just escaped — a two-screen loop on the recovery path for
 * every broken deep link. Warm stacks `dismissTo` the existing Overview;
 * a cold start (no history below) `replace`s this screen with it.
 */

import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import NotFoundScreen from '../+not-found';
import { renderScreen, routerMock, waitFor } from '../../testing/screen';

/**
 * The shared expo-router stub (`jest.setup.ts`) predates `dismissTo` and
 * carries no such method, so the real router's `dismissTo` the screen now
 * calls would be `undefined` under test. Install a spy on the shared
 * `routerMock` object here — the same object the screen receives from
 * `useRouter()` — rather than editing the shared stub from this suite.
 */
const dismissToMock: jest.Mock = ((routerMock as unknown as { dismissTo?: jest.Mock }).dismissTo ??=
  jest.fn());

/** The router stub's `canGoBack` is a jest.fn behind the real router's types. */
function setCanGoBack(value: boolean): void {
  (routerMock.canGoBack as jest.Mock).mockReturnValue(value);
}

beforeEach(() => {
  // `clearAllMocks` (the harness reset) does not restore a `mockReturnValue`
  // a previous test installed, so restate the warm-stack default here.
  setCanGoBack(true);
  dismissToMock.mockClear();
  (routerMock.replace as jest.Mock).mockClear();
});

describe('the not-found screen', () => {
  it('names the likely cause rather than only declaring 404', async () => {
    const result = await renderScreen(<NotFoundScreen />);

    await waitFor(() => expect(result.getByText('That screen does not exist')).toBeTruthy());
    expect(result.getByText(/link may be broken, or the page may have moved/)).toBeTruthy();
    // The unmatched-path cause space is credential-independent: the copy
    // must not blame key visibility for a path no route matched.
    expect(result.queryByText(/credential/)).toBeNull();
    expect(result.queryByText(/check the id and try again/)).toBeNull();
    expect(result.getByText(/it may have expired — Overview is the way back/)).toBeTruthy();
  });

  it('centres the 404 eyebrow and does not double-gutter the block', async () => {
    const result = await renderScreen(<NotFoundScreen />);
    await waitFor(() => expect(result.getByText('That screen does not exist')).toBeTruthy());

    // The eyebrow shares the centred composition (title/body/button/footer
    // are all centred); left-aligned it was the one off-axis element.
    const eyebrowStyle = StyleSheet.flatten(result.getByText('404').props.style as never) as Record<
      string,
      unknown
    >;
    expect(eyebrowStyle.textAlign).toBe('center');

    // Screen already supplies the lg content gutter; a second one on the
    // block put the eyebrow and CTA on a 32dp gutter against the app's
    // 16dp column. The 640-capped block itself carries no horizontal padding.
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
    // An interrupted transition (cancelled predictive-back pop, a
    // `dismissTo` with no '/' below) leaves this screen up; a latch that
    // never reset would leave the sole recovery CTA enabled-looking while
    // every tap silently returned. Real timers, as in the models lock
    // test: fake clocks in this harness leak into later `waitFor` polls.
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
    // The first press commits asynchronously; a second tap in that window
    // re-evaluating `canGoBack()` after a landed `dismissTo` would take the
    // `replace('/')` branch and remount every tab screen. One press, one
    // action.
    setCanGoBack(true);
    const result = await renderScreen(<NotFoundScreen />);

    const action = await waitFor(() => result.getByText('Back to Overview'));
    await fireEvent.press(action);
    await fireEvent.press(action);

    expect(dismissToMock).toHaveBeenCalledTimes(1);
    expect(routerMock.replace).not.toHaveBeenCalled();
  });

  it('sends the user back to the Overview tab', async () => {
    // Warm stack ([(tabs), +not-found]; the stub's `canGoBack` defaults to
    // true and the `beforeEach` above restates it): pop back to the
    // Overview route already there. `push` would duplicate it above this
    // screen and trap hardware Back in a 404 <-> Overview loop; `replace`
    // would likewise leave a second tabs instance in the stack.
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

    // Cold start ([+not-found] only): there is no '/' to dismiss to, so
    // swap this screen for Overview — Back from there exits the app
    // instead of returning to the 404.
    expect(routerMock.replace).toHaveBeenCalledTimes(1);
    expect(routerMock.replace).toHaveBeenCalledWith('/');
    expect(dismissToMock).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});
