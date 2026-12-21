# Hasura GraphQL request protection

The self-hosted Compose service uses `hasura/graphql-engine:v2.47.0` without
an Enterprise license. Hasura's v2 documentation lists depth, node, execution
time, and API rate limits as available on Cloud Professional/Enterprise and
self-hosted Enterprise, not Community Edition. The settings in
`metadata/base/api_limits.yaml` do **not** enforce those limits on this
service. In addition, `bin/start` does not apply that file through its custom
tenant metadata deployment. To use these settings on a supported edition, the
metadata must first be included in the deployment flow. Hasura Enterprise rate
limiting also requires `HASURA_GRAPHQL_RATE_LIMIT_REDIS_URL`; this Compose
service does not configure it.

The active controls for the Community Edition deployment are:

| Protection | Enforced by | Behavior |
| --- | --- | --- |
| Allowed operation set | Hasura global allowlist | Operations in the collections for deployed tenants in `metadata/base/query_collections.yaml` are accepted; other GraphQL operations are rejected. This also rejects unregistered deeply nested operations. |
| GraphQL request rate | `hasura-proxy` (Nginx) | `/v1/graphql`, `/v1alpha1/graphql`, and `/v1beta1/relay` share a limit of 2 HTTP requests/second per peer, with a burst of 20; excess requests return `429`. At most 20 concurrent GraphQL connections are allowed per peer. |
| GraphQL request body size | `hasura-proxy` (Nginx) | Requests to all three GraphQL routes with bodies over 1 MiB return `413`. |
| Query depth/node/time limits | Not applied or enforced by this Community Edition deployment | The allowlist limits the executable operation set instead of providing a general depth threshold. |

The allowlist is global because role-scoped allowlist entries are an Enterprise
feature and are ignored by Community Edition. Hasura does not enforce the
allowlist for the `admin` role. Anonymous clients can only execute explicitly
registered operations, and role permissions still apply independently.

`bin/start` applies the collection and allowlist entries for the selected
tenants after tracking their metadata, preserving other global metadata and
replacing only the collections managed here. This keeps collection operations
for an undeployed tenant out of Hasura metadata. The registered apartment
operations are the live operations from the `frontend-SafeTrust` client. The
two hotel listing operations are restricted by Hasura's existing `anonymous`
table permissions. Keep these entries in sync when frontend GraphQL operations
change. The separate
`dApp-SafeTrust` project targets its own backend/schema and its operation roots
do not match this backend's schema; those operations must not be copied into
this metadata.

The Nginx zones key requests by the TCP peer address they see. When an external
load balancer or ingress sits in front of this Compose stack, the limits may
therefore be shared by traffic from that proxy. If per-client limits are
required, configure trusted client-IP forwarding in the edge proxy and Nginx
using only the actual ingress CIDRs; do not trust arbitrary client-supplied
`X-Forwarded-For` values. HTTP request limits do not count individual messages
sent over an upgraded WebSocket connection; the connection cap still applies.
Only the three GraphQL routes above receive these request limits; paths such as
`/healthz` and `/v1/metadata` continue to proxy to Hasura without them.

## Local manual verification

Run these checks only against a local Compose instance, never production:

1. Start the local stack with `bin/start safetrust hotel_industry`, then
   confirm the proxy is healthy and its startup log has no configuration or
   permission errors:

   ```powershell
   docker compose ps hasura-proxy graphql-engine
   docker compose logs hasura-proxy
   ```

2. POST this unregistered, deeply nested query to
   `http://localhost:8080/v1/graphql` without an admin secret. Hasura should
   reject it because it is not in the allowlist:

   ```graphql
   query UnregisteredDepthProbe {
     hotel_industry_rooms {
       room_type {
         rooms {
           room_type {
             rooms {
               room_type {
                 rooms {
                   room_type {
                     rooms {
                       room_type {
                         rooms {
                           room_type { name }
                         }
                       }
                     }
                   }
                 }
               }
             }
           }
         }
       }
     }
   }
   ```

   Set `$deepQuery` to the query above, then send it without an admin secret:

   ```powershell
   $payload = @{ query = $deepQuery } | ConvertTo-Json -Compress
   & curl.exe -i -sS -H "Content-Type: application/json" `
     --data-binary $payload http://localhost:8080/v1/graphql
   ```

   The registered anonymous operations `AnonymousHotelListings` and
   `AnonymousHotels` remain executable subject to role permissions.

3. Send more than 20 small requests to each GraphQL alias from the same peer
   in a burst. This PowerShell check fails if none are rate-limited:

   ```powershell
   $payload = '{"query":"query UnregisteredRateProbe { __typename }"}'
   foreach ($path in @("/v1/graphql", "/v1alpha1/graphql", "/v1beta1/relay")) {
     $statuses = 1..25 | ForEach-Object {
       & curl.exe -sS -o NUL -w "%{http_code}" `
         -H "Content-Type: application/json" `
         --data-binary $payload "http://localhost:8080$path"
     }
     if ($statuses -notcontains "429") { throw "Expected an HTTP 429 for $path" }
   }
   ```

   A request body larger than 1 MiB should return HTTP `413` on each route.

The test Compose stack intentionally remains available for broad integration
tests; use the main Compose stack for these production-policy checks.

References:

- [Hasura v2 API Limits](https://hasura.io/docs/2.0/security/api-limits/)
- [Hasura v2 Allow List](https://hasura.io/docs/2.0/security/allow-list/)
