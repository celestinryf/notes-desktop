'use strict';
const { setTimeout: sleep } = require('node:timers/promises');

async function waitForToast(page, pattern, timeoutMs = 10000) {
  const start = Date.now();
  let seen = null;
  while (Date.now() - start < timeoutMs) {
    seen = await page.evaluate(() => {
      const toast = document.getElementById('toast');
      return toast && !toast.classList.contains('hidden') ? toast.textContent || '' : null;
    });
    if (seen !== null && pattern.test(seen)) return seen;
    await sleep(100);
  }
  throw new Error('Timed out waiting for a toast matching ' + pattern + (seen === null ? '; no toast showed' : '; the toast said ' + JSON.stringify(seen)));
}

module.exports = { waitForToast };
