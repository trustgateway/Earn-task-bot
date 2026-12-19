(() => {
  const nativeFetch = window.fetch.bind(window);

  function isMiniAppApiRequest(input) {
    try {
      const urlText = typeof input === 'string' || input instanceof URL
        ? String(input)
        : input && typeof input.url === 'string'
          ? input.url
          : '';
      if (!urlText) return false;
      const url = new URL(urlText, window.location.href);
      return url.origin === window.location.origin && url.pathname.startsWith('/miniapp/api/');
    } catch (_) {
      return false;
    }
  }

  window.fetch = function miniAppAuthenticatedFetch(input, init = {}) {
    if (!isMiniAppApiRequest(input)) return nativeFetch(input, init);

    const initData = window.Telegram?.WebApp?.initData;
    if (!initData) return nativeFetch(input, init);

    try {
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      if (init.headers) {
        new Headers(init.headers).forEach((value, name) => headers.set(name, value));
      }
      headers.set('X-Telegram-Init-Data', initData);
      return nativeFetch(input, { ...init, headers });
    } catch (_) {
      return nativeFetch(input, init);
    }
  };
})();
