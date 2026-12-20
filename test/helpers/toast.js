'use strict';

async function waitForToast(page, pattern, timeoutMs = 10000) {
  const shown = await page.waitForFunction(({ source, flags }) => {
    const toast = document.getElementById('toast');
    if (!toast || toast.classList.contains('hidden')) return null;
    const text = toast.textContent || '';
    return new RegExp(source, flags).test(text) ? text : null;
  }, { source: pattern.source, flags: pattern.flags }, { timeout: timeoutMs, polling: 100 });
  return shown.jsonValue();
}

module.exports = { waitForToast };
