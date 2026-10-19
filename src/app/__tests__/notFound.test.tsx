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
 */

import { fireEvent } from '@testing-library/react-native';
import React from 'react';

import NotFoundScreen from '../+not-found';
import { renderScreen, routerMock, waitFor } from '../../testing/screen';

describe('the not-found screen', () => {
  it('names the likely cause rather than only declaring 404', async () => {
    const result = await renderScreen(<NotFoundScreen />);

    await waitFor(() => expect(result.getByText('That screen does not exist')).toBeTruthy());
    expect(result.getByText(/no longer visible to this credential/)).toBeTruthy();
  });

  it('sends the user back to the Overview tab', async () => {
    const result = await renderScreen(<NotFoundScreen />);

    const action = await waitFor(() => result.getByText('Back to Overview'));
    await fireEvent.press(action);

    expect(routerMock.push).toHaveBeenCalledWith('/');
  });
});
