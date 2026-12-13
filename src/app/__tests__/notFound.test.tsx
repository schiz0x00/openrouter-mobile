/**
 * 404 — the screen expo-router routes an unmatched path to.
 *
 * It is reachable by deep link into a model, key or generation id that no
 * longer exists, which is why its copy names the likely cause, and why its one
 * action has to work: a dead end on a phone is a dead end.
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

import { fireEvent } from '@testing-library/react-native';
import React from 'react';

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
});

describe('the not-found screen', () => {
  it('names the likely cause rather than only declaring 404', async () => {
    const result = await renderScreen(<NotFoundScreen />);

    await waitFor(() => expect(result.getByText('That screen does not exist')).toBeTruthy());
    expect(result.getByText(/no longer visible to this credential/)).toBeTruthy();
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
