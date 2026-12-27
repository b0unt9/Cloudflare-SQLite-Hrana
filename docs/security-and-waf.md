# Security and WAF

The databases, the dashboard and the management API share a single domain. This guide shows how to protect them. Replace `db.domain.com` with your domain in all examples.

## Overview

| Path | Protection |
|---|---|
| `/` | None. Redirects to `/dashboard`. |
| `/v2`, `/v3`, `/v3-protobuf` | None. Clients request these paths without an API key to find out which protocols are supported. The response contains no data. |
| `/v2/*`, `/v3/*`, `/v3-protobuf/*` | API key in the `Authorization` header |
| `/<API key>` | API key in the URL of the WebSocket connection |
| `/dashboard`, `/dashboard/*` | Cloudflare Access |
| `/dashboard/graphql` | Cloudflare Access, and the Worker verifies the Access token again |

The Worker verifies an API key completely before it contacts a database's Durable Object. A database UUID is not a secret and does not grant access to anything.

The firewall rules below are an additional layer. They reject unwanted requests before these invoke the Worker, but the server does not depend on them.

## Cloudflare Access

Set up Access in this order:

1. **Attach the custom domain.** Add it to `routes` in `wrangler.jsonc` and run `pnpm run deploy`, as described in the [README](../README.md#deploy-it). Cloudflare creates the DNS record and the certificate. Do this first so that the Access application refers to a hostname that exists and leads to the Worker.

   The management API is safe in the meantime. It rejects every request while `ACCESS_AUD` is empty. The dashboard files are public until step 2 is complete, but they contain no data.

2. **Create one self-hosted application** in Cloudflare Zero Trust with two destinations:

   - `db.domain.com/dashboard`
   - `db.domain.com/dashboard/*`

   Both must belong to the same application, because the Worker accepts a single audience. The wildcard alone does not cover `/dashboard` itself. Add a policy that allows only the people who manage databases.

3. **Configure the Worker.** Copy the application's **Application Audience (AUD) Tag** to `wrangler.jsonc` and deploy again:

   ```jsonc
   "vars": {
     "ENVIRONMENT": "production",
     "ACCESS_TEAM_DOMAIN": "your-team.cloudflareaccess.com",
     "ACCESS_AUD": "<audience tag>"
   },
   ```

4. **Check the result.** In a private browser window, `https://db.domain.com/dashboard` must show the Access login page. `https://db.domain.com/v3` must respond with status `200` without a login.

> [!WARNING]
> Do not protect the whole domain, and do not enable Access for the Worker itself (**Protect this Worker behind Access** or **Protect all Workers**). Database clients cannot log in, and Access rejects WebSocket connections to Workers that are protected in this way.

## WAF custom rules

Create these rules under **Security** in your domain's zone, with the action **Block**. They use two of the five custom rules that the Free plan includes.

### Rule 1: Block unknown paths and methods

This expression works on all plans:

```txt
http.host eq "db.domain.com" and not (
  (http.request.method in {"GET" "HEAD"} and http.request.uri.path eq "/") or
  (http.request.method eq "GET" and http.request.uri.path in {"/v2" "/v3" "/v3-protobuf"}) or
  (http.request.method in {"POST" "OPTIONS"} and http.request.uri.path in {
    "/v2/pipeline" "/v3/pipeline" "/v3/cursor" "/v3-protobuf/pipeline" "/v3-protobuf/cursor"
  }) or
  (http.request.method eq "GET" and
    starts_with(http.request.uri.path, "/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.")) or
  http.request.uri.path eq "/dashboard" or
  starts_with(http.request.uri.path, "/dashboard/") or
  starts_with(http.request.uri.path, "/cdn-cgi/")
)
```

- The version checks must be allowed without an API key. Otherwise clients cannot connect.
- WebSocket URLs contain an API key as their path. All API keys issued by this server start with the same characters, which encode `{"alg":"HS256","typ":"JWT"}`. This prefix is not a secret. The Worker verifies the rest of the key.
- The path `/` is only needed if you do not use the [redirect rule](#redirect-rule-for-the-root-path).
- `/cdn-cgi/` contains the login endpoints of Cloudflare Access.

The `matches` operator requires a Business or Enterprise plan. If you have one, you can replace the two lines about the API key with a condition that checks the whole path:

```txt
  (http.request.method eq "GET" and http.request.uri.path matches
    r"^/eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}$") or
```

### Rule 2: Block database requests without an API key

```txt
http.host eq "db.domain.com" and
http.request.method eq "POST" and
http.request.uri.path in {
  "/v2/pipeline" "/v3/pipeline" "/v3/cursor" "/v3-protobuf/pipeline" "/v3-protobuf/cursor"
} and
not has_key(http.request.headers, "authorization")
```

If you change this rule:

- The keys of `http.request.headers` are always in lowercase, so this check works for every client. `http.request.headers.names` keeps the original case. A comparison such as `any(http.request.headers.names[*] == "authorization")` would block HTTP/1.1 clients that send `Authorization`.
- Do not apply this rule to WebSocket connections. Their API key is part of the URL, and clients do not send the header.
- Do not compare the header value. API keys are verified by the Worker and must not appear in firewall rules.

### Test the rules

```sh
# Allowed: 200
curl --include https://db.domain.com/v3-protobuf

# Allowed by the firewall, rejected by the Worker: 401 with a JSON body
curl --include --request POST --header "Authorization: Bearer invalid" \
  https://db.domain.com/v2/pipeline

# Blocked by the firewall: 403 with an HTML body
curl --include --request POST https://db.domain.com/v2/pipeline
curl --include https://db.domain.com/unknown

# Blocked by the firewall: a database UUID is not a valid path
curl --include https://db.domain.com/00000000-0000-4000-8000-000000000000
```

## Redirect rule for the root path

The Worker redirects `/` to `/dashboard` without using D1 or a Durable Object, but the request still counts as an invocation. A Cloudflare **Single Redirect** does the same for free. Single Redirects run in the `http_request_dynamic_redirect` phase, before the WAF custom rules and the Worker, so these requests never reach either of them. The Free plan includes ten such rules.

In your domain's zone, open **Rules** > **Overview**, select **Create rule** > **Redirect Rule**, and enter:

| Setting | Value |
|---|---|
| When incoming requests match | Custom filter expression |
| Expression | `http.host eq "db.domain.com" and http.request.uri.path eq "/"` |
| Type | Static |
| URL | `https://db.domain.com/dashboard` |
| Status code | `302` |
| Preserve query string | Off |

Keep the host condition. Redirect rules apply to the whole zone, so `http.request.uri.path eq "/"` alone would also redirect the home pages of your other subdomains.

## Rate limits

The Worker counts requests with Cloudflare [rate limiting bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/). HTTP and WebSocket have separate limits, because every query over HTTP is a separate request, while a WebSocket client needs only one connection for any number of queries.

| Binding | Counts | Default | Switch |
|---|---|---|---|
| `HTTP_IP_RATE_LIMITER` | HTTP requests per client address | 600 per 60 seconds | `HTTP_IP_RATE_LIMIT_ENABLED` |
| `HTTP_DB_RATE_LIMITER` | HTTP requests per database | 2000 per 60 seconds | `HTTP_DB_RATE_LIMIT_ENABLED` |
| `WS_IP_RATE_LIMITER` | WebSocket handshakes per client address | 20 per 60 seconds | `WS_IP_RATE_LIMIT_ENABLED` |
| `WS_DB_RATE_LIMITER` | WebSocket handshakes per database | 60 per 60 seconds | `WS_DB_RATE_LIMIT_ENABLED` |

A request that exceeds a limit fails with status `429` and the error code `RATE_LIMITED`.

- **Client addresses** are checked first, before the Worker reads the body, verifies the API key or queries D1. All addresses of an IPv6 `/64` network count as one client, because a single customer usually controls the whole network.
- **Databases** are checked after the API key signature has been verified. Forged keys do not count, so nobody can lock out a database's clients without a valid key.
- **Open connections** are never limited. Durable Objects do not use the rate limiters at all, so queries over WebSocket have no additional overhead.
- The dashboard, the management API, the redirect of `/` and preflight requests (`OPTIONS`) are exempt.

### Change or disable a limit

Edit `wrangler.jsonc` and deploy again:

```jsonc
"vars": {
  // Turns the limit off. "0" and "off" have the same effect.
  "HTTP_IP_RATE_LIMIT_ENABLED": "false"
},
"ratelimits": [
  {
    "name": "WS_IP_RATE_LIMITER",
    "namespace_id": "1003",
    // `limit` is any positive integer. `period` must be 10 or 60 seconds.
    "simple": { "limit": 100, "period": 60 }
  }
]
```

Keep the other entries of both sections. A limit is active unless its switch is `false`, `0` or `off`. If you deploy this server several times in one Cloudflare account, give every deployment its own `namespace_id` values. Workers with the same ID share their counters.

For local development, set the switches in `.dev.vars` instead.

### What to consider

- The counts are approximate, and every Cloudflare location counts on its own. The limits protect the server from floods, but they are not suitable as an exact quota.
- Users behind the same company network or mobile carrier may share an IPv4 address. Raise the limits per client address, or disable them, if legitimate users are rejected.
- Database clients that run on Cloudflare Workers in another zone all have the same address. Raise the limits per client address in this case, too.
- Rejected requests still count as Worker invocations. To stop a large attack before it reaches the Worker, use a WAF rate limiting rule.

## API keys in WebSocket URLs

Browsers and `@libsql/client` cannot send an `Authorization` header with a WebSocket handshake, so the URL contains the API key: `wss://db.domain.com/<API key>`. This allows the Worker to reject strangers before they occupy a connection. In return, the whole URL is a secret:

- Store it like a password, and do not put it in source code, tickets or chat messages.
- The server replaces API keys with `<REDACTED_TOKEN>` in its log output and error messages, and does not pass them on to the Durable Object.
- Cloudflare itself records URLs outside the Worker's control, for example in Workers Logs, in security events, and in HTTP request logs that you export with Logpush. Limit who can read them. If you enable Workers Logs, turn off the automatic invocation logs:

  ```jsonc
  "observability": { "logs": { "enabled": true, "invocation_logs": false } }
  ```

- Prefer keys that expire, and [rotate them](#rotating-api-keys) regularly. Revoking a key closes its connections immediately.

Over HTTP, the API key is sent in the `Authorization` header and never appears in the URL.

## No other entry points

Firewall rules and Access applications apply to your domain. A second address of the Worker would bypass them, so `wrangler.jsonc` disables both kinds that Cloudflare offers:

```jsonc
"workers_dev": false,
"preview_urls": false,
```

Keep these settings, and check them in the Cloudflare dashboard after you change the Worker's domains. Even on another address, API keys remain necessary, and the management API still requires a valid token from your Access application.

Never set `ENVIRONMENT` to `development` or define `ACCESS_DEV_BYPASS` in production. The bypass is limited to `localhost`, but there is no reason to rely on this.

## Rotating API keys

Rotate keys regularly, and whenever someone who knew a key leaves. The dashboard and the [GraphQL API](graphql-api.md#rotation) support this without downtime:

- [ ] Find the key on the **API Keys** page and note which applications use it.
- [ ] Rotate it with a grace period that is long enough to update all of them.
- [ ] Store the new key in your secret manager. It is shown only once.
- [ ] Deploy the new key to every application.
- [ ] Check that all applications work, then revoke the old key or let its grace period end.

If a key has leaked, choose **Immediate** as the grace period, or revoke the key. Its connections are closed at once. If the dashboard shows a warning, revoke the old key again.

Give each application its own key, and use read-only keys wherever possible.

## Rotating JWT_SECRET

`JWT_SECRET` signs all API keys. Changing it invalidates every key immediately, so only do this if the secret itself has leaked:

- [ ] Run `pnpm wrangler secret put JWT_SECRET` with a new random value of at least 32 bytes.
- [ ] Rotate every key with the grace period **Immediate**. The new keys are signed with the new secret.
- [ ] Deploy the new keys to all applications.

WebSocket connections that are already open remain usable until their key is rotated or revoked.
