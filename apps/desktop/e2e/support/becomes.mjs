/** Waits until the window answers yes. page.waitForFunction takes the promise of an async question for a yes and does not wait. */
export async function becomes(page, question, arg, { timeout = 30_000, polling = 100 } = {}) {
  const end = Date.now() + timeout;
  while (!await page.evaluate(question, arg)) {
    if (Date.now() > end) throw new Error('The window did not get there in ' + timeout + ' ms: ' + question);
    await new Promise(resolve => setTimeout(resolve, polling));
  }
}
