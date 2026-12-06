// API client for the Cloudflare Worker (replaces the generated Gadget client).
// Session tokens come from App Bridge's shopify.idToken() — managed install,
// no OAuth, no window.gadgetConfig.

async function sessionToken() {
  if (typeof window === "undefined" || !window.shopify?.idToken) {
    throw new Error("App Bridge is not available");
  }
  return window.shopify.idToken();
}

export async function apiFetch(path, { method = "GET", body } = {}) {
  const send = async () =>
    fetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${await sessionToken()}`,
        ...(body != null ? { "Content-Type": "application/json" } : {}),
      },
      body: body != null ? JSON.stringify(body) : undefined,
    });
  let res = await send();
  // 401 = rejected before doing anything; one retry with a fresh token is safe.
  if (res.status === 401) {
    await new Promise((r) => setTimeout(r, 400));
    res = await send();
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Request failed: ${res.status}`);
  return data;
}

// Keep the SAME method names the Gadget client exposed, so callers barely
// change. Add one entry per api.* / useFindMany / useGlobalAction call site.
export const api = {
  getShop: () => apiFetch("/api/shop"),
  getConfig: () => apiFetch("/api/config"),
  getSubscription: () => apiFetch("/api/subscription"),
  // e.g. getWidgets: () => apiFetch("/api/widgets"),
};
