// Loaded into every page of a Firefox profile with "Hide the automation flag" on (browser.initScript).
// Playwright's Firefox reports navigator.webdriver = true and ignores the dom.webdriver.enabled pref;
// a regular Firefox reports false from a getter on Navigator.prototype, so do the same.
(() => {
  try {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true, enumerable: true });
  } catch {}
})();
