// coi-serviceworker — makes this page cross-origin isolated on hosts that
// cannot set COOP/COEP headers (GitHub Pages). The Zama TFHE WASM build
// creates shared WebAssembly memory, which browsers only allow in a
// cross-origin-isolated context (SharedArrayBuffer). This service worker
// rewrites same-origin responses to add the isolation headers, then the
// page reloads once so the headers take effect on the document itself.
//
// Page side: register the worker (this file) and reload once it controls
// the page. A sessionStorage counter caps reloads at 2 to avoid loops in
// browsers where isolation still cannot be achieved.
if (typeof window !== "undefined") {
  (function () {
    if (window.crossOriginIsolated) return;
    if (!("serviceWorker" in navigator)) return;
    var KEY = "bbd-coi-reloads";
    var tries = 0;
    try { tries = parseInt(sessionStorage.getItem(KEY) || "0", 10) || 0; } catch (e) {}
    function reloadOnce() {
      if (tries >= 2) return;
      try { sessionStorage.setItem(KEY, String(tries + 1)); } catch (e) {}
      window.location.reload();
    }
    navigator.serviceWorker
      .register(window.document.currentScript.src)
      .then(function (reg) {
        reg.addEventListener("updatefound", reloadOnce);
        if (reg.active && !navigator.serviceWorker.controller) reloadOnce();
      })
      .catch(function (err) { console.warn("coi-serviceworker registration failed:", err); });
    navigator.serviceWorker.addEventListener("controllerchange", reloadOnce);
  })();
} else {
  // Service-worker side: add isolation headers to every response.
  self.addEventListener("install", function () { self.skipWaiting(); });
  self.addEventListener("activate", function (event) {
    event.waitUntil(self.clients.claim());
  });
  self.addEventListener("fetch", function (event) {
    var req = event.request;
    if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
    event.respondWith(
      fetch(req)
        .then(function (response) {
          if (response.status === 0) return response;
          var headers = new Headers(response.headers);
          headers.set("Cross-Origin-Embedder-Policy", "require-corp");
          headers.set("Cross-Origin-Opener-Policy", "same-origin");
          headers.set("Cross-Origin-Resource-Policy", "cross-origin");
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: headers,
          });
        })
        .catch(function (err) {
          console.error("coi-serviceworker fetch failed:", err);
          throw err;
        })
    );
  });
}
