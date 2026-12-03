# Production HTTPS and proxy trust

Set `ORDERFLOW_PUBLIC_HOST` to the public API hostname without a scheme, port
or path. Set `BETTER_AUTH_URL` to the corresponding HTTPS URL and list the
HTTPS browser origins allowed to call it in `TRUSTED_ORIGINS`. Publish TCP ports
80 and 443 to Caddy. Point DNS to a reachable origin address. Caddy redirects
HTTP to HTTPS and obtains and renews its public certificate through ACME.
Keep the Compose `caddy_data` volume across deployments. For a local
rehearsal, set `ORDERFLOW_TLS_ISSUER=internal` and pass Caddy's local CA
certificate to the test client. The CA certificate is at
`/data/caddy/pki/authorities/local/root.crt` in the Caddy container.

Caddy checks `/api/health/ready` on each API every five seconds and distributes
requests across available replicas. An unhealthy replica reenters rotation
after it passes readiness. Caddy makes a single upstream attempt per request
and opens a fresh upstream connection so a mutation cannot be replayed after a
connection error. It limits upstream connection establishment to two seconds
and waits up to 20 seconds for response headers.

The proxy rejects request bodies over 102,400 bytes with HTTP 413 before
forwarding them. The size check applies to declared and streamed request
bodies, and the accepted body bytes are preserved for Stripe's signature
verification. Access logs retain request method, client and peer IP, response
status, size and duration. They omit request URLs, headers and response
headers. API telemetry records the application route template.

## Client IP and HTTPS scheme

The API trusts only Caddy's static address on the private proxy network. Compose
uses `ORDERFLOW_CADDY_PRIVATE_IP` to set both that address and the APIs'
`HTTP_TRUSTED_PROXY_ADDRESSES`. The default is `172.30.61.2`. Adjust
`ORDERFLOW_PROXY_SUBNET` when moving that address to another subnet. The API
accepts a comma-separated list of literal proxy IP addresses and requires
`HTTP_TRUST_PROXY=false` or an unset value in staging and production.
Caddy resolves each replica through its alias on the private proxy network.
The private application ports stay unpublished.

Caddy overwrites `X-Forwarded-For`, `X-Forwarded-Host` and
`X-Forwarded-Proto` at the boundary. Express uses the socket peer to decide
whether to trust the forwarded values. The business and Better Auth rate
limiters both use the client IP that Express resolves and share their counters
across replicas through Redis. In the default `dns-only` mode, Caddy takes the
client address from the incoming connection.

## Optional Cloudflare proxy

Keep the Cloudflare DNS record in **DNS only** mode for the standard
deployment. If using Cloudflare's HTTP proxy, switch the record to **Proxied**
and use **Full (strict)** for encryption to the origin. Configure Cloudflare
to bypass caching for the API hostname, including authentication and webhooks.
[Cloudflare Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)

Set `ORDERFLOW_CLOUDFLARE_MODE=proxied` and populate
`ORDERFLOW_CLOUDFLARE_PROXY_RANGES` with the complete current Cloudflare HTTP
proxy CIDRs, as a space-separated list. Update both the list and the host
firewall when Cloudflare changes the addresses. Caddy uses the connection's
source address to allow traffic to the API and accepts `CF-Connecting-IP` only
from those ranges. An empty list denies access to the API in this mode.
[Cloudflare IP ranges](https://www.cloudflare.com/ips/)

Enforce the same IPv4 and IPv6 source restrictions for published origin ports
80 and 443 at the provider firewall or in the Docker forwarding path. Verify
that a client outside Cloudflare cannot reach the origin with the API hostname
as SNI. Cloudflare IPs are shared across zones. Use zone-specific Authenticated
Origin Pulls with a corresponding Caddy client certificate trust configuration
if the origin also needs to authenticate its own Cloudflare zone.
[Cloudflare origin allowlisting](https://developers.cloudflare.com/fundamentals/concepts/cloudflare-ip-addresses/),
[Authenticated Origin Pulls](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/)
