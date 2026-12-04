# Capability Gap Register

User-facing capabilities a commerce product commonly has that the `v0.9.4`
API does not support. The frontends do not fake these: no placeholder
buttons, no simulated success. Each entry names the supported alternative, if
any. Adding a capability is a backend product decision, not frontend work.

| Area | Missing capability | Frontend behavior |
|---|---|---|
| Storefront | Product lookup by slug | Product URLs use the product ID; the slug is a cosmetic trailing segment |
| Storefront | Stock on product pages | Availability is shown from cart and checkout quote lines only |
| Storefront | Sorting, price filters | Only category, store and text search filters are offered |
| Storefront | Guest cart and guest checkout | "Add to cart" asks the visitor to sign in, then returns to the product |
| Storefront | Addresses, shipping methods, taxes, promotions | Not shown; totals are exactly the API's totals |
| Storefront | Wishlist, reviews, social sign-in | Not shown |
| Account | Account deletion, email change | Not shown (disabled in the Better Auth configuration) |
| Merchant | Image upload, store logo and banner | Products accept HTTPS image URLs (up to 8) |
| Merchant | Store unpublish, slug change | Not shown; platform suspension is an admin action |
| Merchant | Product deletion, variants and options | Archive is the supported end of life |
| Merchant | Fulfilment, shipping, refunds | Orders are read-only |
| Merchant | Customer details on orders | Not shown (the API returns none) |
| Merchant | Invitation email delivery | Team page is read-only; no invite action |
| Merchant | Analytics, payouts | Not shown |
| Admin | Listing all organizations and members | Stores list shows each store's organization ID |
| Admin | Product moderation | Not shown |
| Admin | Category unarchive, hierarchy | Archive only; flat categories |
| Admin | Manual refunds | Only automatic compensating refunds exist; payments are read-only apart from reconciliation |
| Admin | Analytics, revenue, platform statistics, audit log | Overview links to work queues; no invented totals |
| Admin | Search on admin lists | Status filters only, where the API supports them |
| Admin | Two-factor authentication | Not available; impersonation and user removal are deliberately excluded from the UI |
| Admin | Per-session revoke for a user | Better Auth needs the session token, which the proxy never exposes; "Sign out everywhere" revokes all of a user's sessions |
| Admin | Payment lookup by order | Order details do not link their payment (the payments list has no checkout filter); payments link to their order |
| Admin | User search by name, role or ban state | Users are searched by email only |
| Admin | Store search and status filter | The stores list is paginated only |
| Lists | Meaningful ordering | Stores, products, categories and applications come back in a stable but arbitrary order (`id DESC` over random UUIDs). Pagination is correct; the UI does not label lists as newest-first |
| Storefront | Store lookup by id | Products carry only `storeId`; store names come from one request for the first 100 active stores. Beyond 100 stores, product cards omit the store name |
| Storefront | Search stemming | Search matches whole words (`simple` text search): "pen" finds "Pen Set", "pens" does not |
| Payments | Card entry for Stripe test mode | Not implemented: verifying Stripe Elements needs Stripe test credentials, which are unavailable. The storefront supports the disabled provider (explained, never faked) and the simulated sandbox (confirmed asynchronously by the provider) |
| Payments | Stripe publishable key from the API | Not needed until card entry is implemented |
