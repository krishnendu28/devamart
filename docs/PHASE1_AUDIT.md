# Phase 1 Audit — DevaMart (D1–D16)

Date: 2026-03-14 (local audit)  
Scope: read-only code/config inspection + live endpoint smoke checks. No destructive tests, no load tests, no production data mutation.

## Live endpoints (smoke)

| Target | Result | Evidence |
|---|---|---|
| `GET https://devamart-api.vercel.app/api/health` | PASS (200) | `{"ok":true,"service":"DevaMart API","db":"ok"}`; security headers present (HSTS, nosniff, DENY, CSP) |
| `GET https://devamart-api.vercel.app/api/products?limit=1` | PASS (200) | JSON catalog response |
| `https://devamart-shop.vercel.app` | PASS (200) | HTML served, CSP/HSTS/XFO/nosniff present, Vercel cache HIT |
| `https://devamart-admin.vercel.app` | PASS (200) | HTML served, CSP/HSTS/XFO/nosniff present |
| `GET /api/categories` | PASS | 5 categories, 70 products total |
| `GET /api/banners` | PASS | 1 active banner |
| `GET /api/payment/gateway` | PASS | `{"mode":"demo","key_id":""}` (no live Razorpay keys) |
| `GET /api/chat/welcome` | PASS | chatbot responds |
| `GET /api/content/contact` | PASS | contact content served |

## Repo / deploy map

- Monorepo: `server/` (Express API), `client-user/` (Vite React storefront), `client-admin/` (Vite React admin).
- Git: `main`, clean except local `.env.example` (untracked during audit). Latest deployed baseline commit: `6d51ae7`.
- Vercel configs: each app has `vercel.json` (`server` uses `@vercel/node` route-all; clients are Vite SPA rewrites + security headers).
- Server runtime: Node/Express exported as serverless handler (`server/src/index.js`). Socket.IO is attached but not durable on serverless (no sticky WS guarantee).
- DB: SQLite (`better-sqlite3`) at `/tmp` on Vercel, durability via Vercel Blob revisioned snapshot chain + write lease (`server/src/persist.js`). This is a bridge, not D3 target architecture.
- Auth: JWT Bearer (`server/src/auth.js`), 7d expiry; admin/user role enforced by middleware. Tokens stored in localStorage (user/admin separate keys). No cookie session.
- Payments: Razorpay integration exists (`server/src/routes/payment.js`) but live mode inactive (`demo`); demo completion is blocked when live keys exist; verify checks signature + amount/currency/capture.
- Tests: `server/test-api.js` (API smoke/integration), `server/ai-test.js`, `server/beta-test.js` (scripts exist; beta/load-style tests must not run against production).

## Connection matrix (current)

| Connection | Current state | Evidence | D1-D16 target | Gap |
|---|---|---|---|---|
| Storefront -> API | PASS (live) | shop loads; API health/products OK | Same, with env-driven API base + error handling | Need stricter runtime config validation |
| Admin -> API | PASS (live) | admin loads; login endpoint exists | Same + realtime updates | No durable realtime channel |
| API -> DB | PASS (bridge) | `/api/health` db ok; SQLite+Blob snapshot chain | Managed PostgreSQL + pooler + read replica | Major migration: schema/data/access layer/pooling |
| API -> cache/Redis | FAIL (none) | no Redis in code/deps | Redis for cache/rate-limit/queue/SSE pubsub | Add adapter + env config |
| API -> search | FAIL (none) | no ES/OpenSearch; product search is SQL `LIKE` | ES/OpenSearch index, Postgres source of truth, outbox/worker + reindex | Add search adapter + sync worker + fallback |
| API -> payment gateway | PARTIAL | Razorpay code present; gateway mode demo | Online/UPI only, webhook signature verification, pending/failed/duplicate/refund handling | Remove COD path, add webhook endpoint/idempotency, configure keys |
| Payment webhooks -> API | FAIL (missing) | no webhook route in payment routes | Verified webhook endpoint | Implement |
| API -> storage (images/assets) | PARTIAL | product images external URLs / local logo; Blob used for DB snapshots | Managed object storage/CDN for assets | Define asset pipeline; keep logo local/static for now |
| API -> email/SMS | FAIL (none) | no mail/SMS provider | Admin notification email for feedback/orders as needed; optional SMS | Add provider adapter |
| Realtime (admin<->storefront) | PARTIAL/UNSAFE for prod | Socket.IO used client/server; serverless cannot hold durable WS | Managed realtime (Ably/Pusher/Supabase Realtime) or SSE+Redis + ISR revalidation | Replace with adapter; keep polling fallback |
| Cross-subdomain auth | RISK | tokens in localStorage; no cookie sharing; separate apps on `*.vercel.app` | Works across configured domains | If cookie auth added, needs custom domain/public-suffix-safe design |
| API -> deploy platform env | PARTIAL | env examples exist; live secrets unknown | Complete env matrix + secrets in Vercel | Provision/verify secrets (not in repo) |

## End-to-end workflow status (code + live smoke)

| Workflow | Status | Evidence / break point |
|---|---|---|
| Browse catalog / product detail | PASS | `/api/products`, `/api/categories` live; product detail route exists |
| Cart (guest) | PASS | cart is browser-local (`CartContext` localStorage); cart page public |
| Signup/login | PASS (code/live API surface) | auth routes present; demo/admin creds documented; JWT auth |
| Checkout create order | PASS but policy-noncompliant | `orders.js` accepts `cod` or `online`; adds shipping `0` over 499 else 49; no server-side delivery-fee config model |
| Online payment demo | PASS (demo) | gateway mode demo; `/payment/init` and demo complete flow exist |
| Razorpay live verify | PARTIAL | code verifies signature/amount/capture but no webhook/idempotency/failure-state model |
| Admin order status update | PASS | admin routes + Socket.IO emit; no tracking UI gating by feature flag |
| Contact/feedback | PARTIAL | contact form posts to `/api/content/contact` but stores only chatbot-like/contact message? actually stores in `contact_messages` table; no admin inbox UI, no validation/rate-limit on content route, no email notification |
| Product availability | PARTIAL / wrong for D5 | uses `available` + `coming_soon` + `stock`; D5 requires `availability` boolean/timestamp and "Coming Soon" only when OFF; seed currently makes many items available |
| Price update | PARTIAL | admin product PATCH allows price/mrp/stock but no paise-integer enforcement, no audit log, no "who/when/old/new" history |
| Search | PARTIAL (not D15) | SQL `LIKE` in products route; no ES/OpenSearch/index/sync |
| Realtime sync | PARTIAL | Socket.IO emits for orders/products; no authorized durable channel/reconnect resync/cache revalidation strategy |

## D1–D16 gap summary (priority)

### P0 (policy/security/correctness)
- D8: COD still present in API validation, checkout UI, admin payment labels, chatbot/content/SEO. Server must reject COD.
- D7: free-delivery threshold (`>=499`) present in cart/checkout/orders and marketing copy/SEO.
- D10: tracking page/links still exposed (`/track`, nav/footer/orders links, chatbot suggestions) and not behind `FEATURE_ORDER_TRACKING=false`.
- D9: replacement flow copy exists in returns content/chatbot; no `/terms-and-conditions#returns` redirect behavior.
- D5: availability model mismatched (`available`/`coming_soon`/stock vs required `availability` boolean+timestamp). Product visibility currently hides unavailable items from catalog; D5 requires visible "Coming Soon" + disabled cart.
- D6: prices stored as REAL; no paise integer model; admin price edits not audit-logged.
- D2: contact form lacks strong validation/rate limit and admin inbox/read/unread/CSV; no notification email.

### P1 (architecture/scale)
- D3: no managed Postgres/pooler/read replica.
- D14: no durable realtime adapter / ISR revalidation hooks.
- D15: no ES/OpenSearch/outbox/reindex.
- D13: no console-error E2E gate / accessibility CI gate.

### P2 (UX/brand)
- D1: logo image rotated via CSS (`transform: rotate(-4deg)` in `client-user/src/index.css`); needs straight/aligned asset/CSS across header/footer/favicon/og.
- D4: no live Crystals section on landing page.
- D11/D12: chatbot is basic widget; no genie intro/pranam/2.5s cap/skip-once-per-session/3D lazy-loaded experience; fonts not self-hosted with Devanagari/Bengali confirmation.

## Safe next implementation slices (reversible)

1. **Config/flags foundation**: add server/client feature flags (`FEATURE_ORDER_TRACKING`, `FEATURE_COD`, `FEATURE_FREE_DELIVERY`, realtime/search providers) defaulting to safe values.
2. **D7/D8/D9/D10 policy enforcement**: server rejects COD; remove COD/free-delivery UI; hide tracking behind flag; remove replacement actions and route to T&C returns anchor.
3. **D5/D6 data model**: add migrations for `availability` + `availability_changed_at` + paise price fields + price audit table; keep compatibility view; add dry-run script for crystal-only availability flip.
4. **D2 feedback**: validate/rate-limit contact, store structured feedback fields, admin inbox endpoints/UI, CSV export.
5. **D4/D1/D11/D12**: crystals section from live API; straighten logo; replace chat widget with accessible genie intro + lazy 3D.
6. **D15/D14 adapters**: Postgres FTS / ES adapter interface + outbox; realtime adapter interface (managed/SSE) + polling fallback.

## Assumptions / blockers (needs confirmation)

- Use cheapest/free-tier managed services with adapters: Neon/Supabase Postgres, Upstash Redis, Bonsai/Elastic Cloud/Algolia-free-tier alternative only if ES-compatible not feasible; Ably/Pusher/Supabase Realtime/SSE fallback. **Blocked on credentials/cost approval.**
- Razorpay remains payment provider for INR/UPI. **Blocked on keys/webhook secret for live mode.**
- D5 "only crystals ON" is a data flip; will run dry-run first and require confirmation before applying to production data.
- Public-suffix `*.vercel.app` prevents shared cookie auth across subdomains; current Bearer-token approach works. Custom domain recommended before cookie-based SSO.
- Legal copy (no COD/replacement/returns) requires Indian legal review before final publication.
