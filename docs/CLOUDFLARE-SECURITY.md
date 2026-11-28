# Cloudflare permissions for KEVOS CAD

The Cloudflare account holding kevos.com also holds other products: other zones, other Workers and the R2 bucket
`bizomat-mcp-data`, which belongs to BIZOMAT. KEVOS CAD's tokens are made so they cannot read or change any of that.

## What can be limited to one R2 bucket (checked 27 Nov 2026)

| Permission | Scope | Used by KEVOS CAD |
| --- | --- | --- |
| Workers R2 Storage Bucket Item Read / Write | One or more named buckets | No token needs it today |
| Workers R2 Storage Read / Write | The whole account: every bucket | Never given to a KEVOS CAD token |
| Workers R2 Storage Metadata Read | The whole account | Never |

The bucket-scoped permissions cover object reads and writes only. They work through R2's S3-compatible API, not
Cloudflare's REST API, which Wrangler uses. Creating a bucket, or Wrangler's `r2 object` commands, needs the
account-wide permission, and that would also reach `bizomat-mcp-data`.

So the deploy tokens hold **no R2 permission at all**:

- **The server's own data:** the server reaches R2 only through the Worker's bucket binding
  (`kevos-cad-data`, or `kevos-cad-staging-data` for staging), which is set in the Wrangler configuration. No token is
  involved at runtime.
- **Buckets are made once by the owner, in the dashboard:** R2 > Create bucket.
- **The deploy workflows never make buckets.** A deploy fails, saying so, if its bucket is missing.
- **Optional object checks:** to look at a bucket's objects from outside, make an R2 API token (R2 > Manage API
  tokens) with **Object Read only**, limited to `kevos-cad-staging-data`, and use it with an S3 client. The
  end-to-end test does not need it: the restores after each restart prove the data is in R2.

## The tokens

Make each one under My Profile > API Tokens > Create Token > Custom token. Store each as a GitHub repository secret,
never in a file.

**Production deploy** (`CLOUDFLARE_API_TOKEN`, used only by `kevos-deploy.yml`):

| Permission | Scope |
| --- | --- |
| Account: Workers Scripts, Write | the account |
| Account: Workers Containers, Write | the account |
| Account: Account Settings, Read | the account |
| Zone: Workers Routes, Write | **only** the zone kevos.com |

The Custom Domain kevos.com needs the zone permission (every subdomain redirects at the edge and is not a Custom
Domain). Limit it to kevos.com so the token cannot
touch any other zone. If the first deploy reports that Custom Domains also need Zone DNS Write, add it for kevos.com
only.

**Staging deploy** (`CLOUDFLARE_STAGING_API_TOKEN`, used only by `kevos-staging.yml`):

| Permission | Scope |
| --- | --- |
| Account: Workers Scripts, Write | the account |
| Account: Workers Containers, Write | the account |
| Account: Account Settings, Read | the account |

There is no zone permission and no R2 permission: staging lives only on workers.dev.

Set a token expiry (for example 90 days) and, where possible, restrict the client IP ranges. Revoke a token as soon as
it is not needed.

## What remains shared

Workers Scripts Write and Workers Containers Write cannot be limited to one Worker. A KEVOS CAD deploy token could
technically change another Worker on the same account. It is never used that way: the workflows deploy only
`kevos-cad` and `kevos-cad-staging`, and only by name in their Wrangler configuration.

Full separation needs a Cloudflare account of KEVOS CAD's own:

1. Move the zone kevos.com to it.
2. Run the Worker, the Container and R2 there.
3. Point `CLOUDFLARE_ACCOUNT_ID` at it.

Recommended before real customer data is stored.

## No Cloudflare Access in front of KEVOS CAD

AI apps and the Windows computers sign in to KEVOS CAD itself: its OAuth, its private addresses, its signed device
requests. An Access application or an MCP Server Portal on kevos.com would answer first and break both, so there is
none (docs/MCP-ENDPOINT.md). The portal made on 27 Nov 2026 was deleted that day with its Access application. None of the
tokens above has an Access or Zero Trust permission.

## Secrets

- `SETUP_KEY` is set per Worker (production and staging have their own) on standard input, never on a command line.
  Delete it once the owner account exists.
- The server's own keys (the command-signing key, the add-in keys and OAuth signing) live in its data folder in its
  own bucket. Production and staging never share a bucket, so they never share a key.
- No credential is stored in this repository (`tests/test_isolation.py` checks the runtime code and the Wrangler files).
