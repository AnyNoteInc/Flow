/** Picks an option the way a person does: opens the list and clicks a row.
 * The option is its value, or { label } with the text of the row. */
export async function choose(select, option) {
  if (typeof option === 'string' && await chosen(select) === option) return;
  const rows = await open(select);
  const row = typeof option === 'string'
    ? rows.and(select.page().locator('[data-value=' + JSON.stringify(option) + ']'))
    : rows.filter({ has: select.page().getByText(option.label, { exact: true }) });
  await row.click();
  await rows.first().waitFor({ state: 'hidden' });
}

/** The value of the chosen option. */
export const chosen = select => select.getAttribute('data-value');

/** Opens the list and returns its rows. Close it with Escape when nothing is chosen. */
export async function open(select) {
  await select.click();
  const rows = select.page().locator('.flow-select-popup:visible').getByRole('option');
  await rows.first().waitFor();
  return rows;
}
