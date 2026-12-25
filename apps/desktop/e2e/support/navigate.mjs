/** Opens a tab of a section the way a person does: the section in the menu, then its tab. */
export async function openTab(page, section, tab) {
  await page.getByRole('navigation', { name: 'Основная навигация' }).getByRole('link', { name: section, exact: true }).click();
  await page.getByRole('navigation', { name: 'Раздел «' + section + '»' }).getByRole('link', { name: tab, exact: true }).click();
}
