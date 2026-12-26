import assert from 'node:assert/strict';
import { until } from './workflow.mjs';

/** Waits until the core reports this state of the connection to the team server. */
export const teamState = (page, state) => until(page, async state => {
  const view = await window.flow.team.status();
  return view.status.state === state && view;
}, state);

/** Enrolls this device with a one-time code and turns the team mode on. The stand has no screen for it (S8-05). */
export async function joinTeam(page, server, code) {
  const view = await page.evaluate(input => window.flow.team.enroll(input), { server, code });
  assert.deepEqual([view.enrolled, view.problem], [true, null]);
  await page.evaluate(() => window.flow.team.mode('team'));
  return teamState(page, 'online');
}
