// ============================================================
// 📱 MINI APP — SHARED BOOTSTRAP (v2026 update)
// - Initialises the Telegram WebApp (ready / expand / colours)
// - Automatically sends the signed initData + user id headers
//   on every /miniapp/api/* request so the backend can verify
//   the Telegram session instead of trusting URL parameters.
// Loaded by every Mini App page right after telegram-web-app.js.
// ============================================================
(function () {
  var tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;

  if (tg) {
    try { tg.ready(); } catch (e) { }
    try { tg.expand(); } catch (e) { }
    try { if (tg.setHeaderColor) tg.setHeaderColor("#000000"); } catch (e) { }
    try { if (tg.setBackgroundColor) tg.setBackgroundColor("#000000"); } catch (e) { }
    try { if (tg.enableVerticalSwipes) tg.enableVerticalSwipes(); } catch (e) { }
  }

  function getInitData() {
    return tg && tg.initData ? String(tg.initData) : "";
  }

  function getUserId() {
    if (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id) {
      return String(tg.initDataUnsafe.user.id);
    }
    try {
      return localStorage.getItem("miniapp_test_id") || "";
    } catch (e) {
      return "";
    }
  }

  window.MiniAppAuth = {
    tg: tg,
    getInitData: getInitData,
    getUserId: getUserId
  };

  if (window.__miniAppFetchPatched) return;
  window.__miniAppFetchPatched = true;

  var originalFetch = window.fetch.bind(window);

  function isMiniAppApi(url) {
    return String(url || "").indexOf("/miniapp/api/") >= 0;
  }

  window.fetch = function (input, init) {
    try {
      var url = "";
      if (typeof input === "string") url = input;
      else if (input && input.url) url = input.url;

      if (isMiniAppApi(url)) {
        var baseHeaders = null;
        if (init && init.headers) baseHeaders = init.headers;
        else if (typeof Request !== "undefined" && input instanceof Request) baseHeaders = input.headers;

        var headers = new Headers(baseHeaders || undefined);
        var initData = getInitData();
        var userId = getUserId();
        if (initData && !headers.has("X-Telegram-Init-Data")) headers.set("X-Telegram-Init-Data", initData);
        if (userId && !headers.has("X-User-Id")) headers.set("X-User-Id", userId);
        init = Object.assign({}, init || {}, { headers: headers });
      }
    } catch (e) { }
    return originalFetch(input, init);
  };
})();
