/**
 * Test doubles: a fake Shopify (per-shop tokens, refresh-token ROTATION,
 * subscriptions, webhook subscriptions) and a fake Gadget
 * internal GraphQL API. Installed by stubbing global fetch.
 */
import { createHmac } from "node:crypto";

export const API_KEY = "test-api-key";
export const API_SECRET = "test-api-secret";

export interface FakeShop {
  domain: string;
  /** Currently valid access tokens. */
  accessTokens: Set<string>;
  /** Currently valid refresh token (rotates on every use). */
  refreshToken: string | null;
  subscriptions: ({ name: string; status: string } & Record<string, any>)[];
  webhooks: { id: string; topic: string; uri: string }[];
  refreshCalls: number;
  exchangeCalls: number;
}

let seq = 0;
const next = (p: string) => `${p}_${++seq}`;

/** App-specific Admin API responses: return a Response to handle the query, undefined to fall through. */
export type AppGraphqlHandler = (shop: FakeShop, query: string, variables: Record<string, any>) => Response | undefined;

export function fakeShopify(appHandler?: AppGraphqlHandler) {
  const shops = new Map<string, FakeShop>();

  function add(domain: string, init: Partial<FakeShop> = {}): FakeShop {
    const s: FakeShop = {
      domain,
      accessTokens: new Set(),
      refreshToken: null,
      subscriptions: [],
      webhooks: [],
      refreshCalls: 0,
      exchangeCalls: 0,
      ...init,
    };
    shops.set(domain, s);
    return s;
  }

  async function handle(url: URL, init: RequestInit): Promise<Response> {
    const shop = shops.get(url.host);
    if (!shop) return new Response("unknown shop", { status: 404 });
    const body = JSON.parse(String(init.body ?? "{}"));

    if (url.pathname === "/admin/oauth/access_token") {
      if (body.client_id !== API_KEY || body.client_secret !== API_SECRET) return json({ error: "bad client" }, 401);
      if (body.grant_type === "refresh_token") {
        shop.refreshCalls++;
        if (!shop.refreshToken || body.refresh_token !== shop.refreshToken) return json({ error: "invalid_grant" }, 400);
        const access = next("shpat");
        shop.refreshToken = next("shprt"); // rotation: the old one is dead now
        shop.accessTokens.add(access);
        return json({ access_token: access, expires_in: 86400, refresh_token: shop.refreshToken, refresh_token_expires_in: 7776000 });
      }
      if (body.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange") {
        shop.exchangeCalls++;
        const access = next("shpat_offline");
        shop.accessTokens.add(access);
        return json({ access_token: access, scope: "read_products,write_products" });
      }
      return json({ error: "unsupported" }, 400);
    }

    if (url.pathname.endsWith("/graphql.json")) {
      const token = (init.headers as Record<string, string>)["X-Shopify-Access-Token"];
      if (!shop.accessTokens.has(token)) return new Response("Invalid API key or access token", { status: 401 });
      const q: string = body.query;
      const v = body.variables ?? {};
      if (q.includes("currentAppInstallation")) {
        return json({ data: { currentAppInstallation: { activeSubscriptions: shop.subscriptions } } });
      }
      // App-specific Admin API queries (match on operation name): pass a handler to fakeShopify().
      const appRes = appHandler?.(shop, q, v);
      if (appRes) return appRes;
      if (q.includes("webhookSubscriptionDelete")) {
        shop.webhooks = shop.webhooks.filter((w) => w.id !== v.id);
        return json({ data: { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: v.id, userErrors: [] } } });
      }
      if (q.includes("webhookSubscriptions(")) {
        return json({ data: { webhookSubscriptions: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: shop.webhooks } } });
      }
      if (q.includes("shop {") || q.includes("shop{")) {
        const now = new Date().toISOString();
        return json({
          data: {
            shop: {
              id: `gid://shopify/Shop/${shop.domain.length}`, myshopifyDomain: shop.domain, name: `Shop ${shop.domain}`,
              email: "owner@example.com", contactEmail: null, primaryDomain: { host: shop.domain },
              plan: { displayName: "Basic" }, ianaTimezone: "Europe/Berlin", currencyCode: "EUR", createdAt: now, updatedAt: now,
            },
          },
        });
      }
      return json({ errors: [{ message: `fake shopify: unhandled query ${q.slice(0, 60)}` }] });
    }
    return new Response("not found", { status: 404 });
  }

  return { shops, add, handle };
}

/** Fake Gadget internal API: list<Model>(first, after) with real cursor paging. */
export function fakeGadget(apiKey: string, data: Record<string, any[]>, pageSize = 2) {
  return async (url: URL, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).Authorization;
    if (auth !== `Bearer ${apiKey}`) return json({ errors: [{ message: "Unauthorized: invalid API key" }] }, 401);
    const { query, variables } = JSON.parse(String(init.body));
    const model = /list(\w+)\(/.exec(query)![1];
    const records = data[model[0].toLowerCase() + model.slice(1)] ?? [];
    const start = variables.after ? Number(variables.after) : 0;
    const page = records.slice(start, start + pageSize);
    const end = start + page.length;
    return json({
      data: { internal: { [`list${model}`]: {
        pageInfo: { hasNextPage: end < records.length, endCursor: String(end) },
        edges: page.map((node) => ({ node })),
      } } },
    });
  };
}

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ---------------------------------------------------------- signing ---
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function sessionToken(shopDomain: string, { secret = API_SECRET, expOffset = 60 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({
    iss: `https://${shopDomain}/admin`, dest: `https://${shopDomain}`, aud: API_KEY,
    sub: "1", exp: now + expOffset, nbf: now - 5, iat: now - 5, sid: "s",
  }));
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

/** Shopify app-proxy query string, signed the way Shopify does it. */
export function proxyQuery(shopDomain: string, secret = API_SECRET) {
  const params: Record<string, string> = {
    shop: shopDomain, path_prefix: "/a/app", timestamp: String(Math.floor(Date.now() / 1000)), logged_in_customer_id: "",
  };
  const message = Object.entries(params).map(([k, v]) => `${k}=${v}`).sort().join("");
  const signature = createHmac("sha256", secret).update(message).digest("hex");
  return new URLSearchParams({ ...params, signature }).toString();
}

export function webhookHmac(body: string, secret = API_SECRET) {
  return createHmac("sha256", secret).update(body).digest("base64");
}
