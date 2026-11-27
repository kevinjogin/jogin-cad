# The KEVOS CAD MCP endpoint and its sign-in

Decision (owner, 27 Nov 2026): KEVOS CAD uses its own native MCP server and its own OAuth. No Cloudflare Access and no
Cloudflare MCP Server Portal stands in front of it.

## What AI apps connect to

| | Production | Staging |
| --- | --- | --- |
| MCP endpoint | https://kevos.com/mcp | https://kevos-cad-staging.kevinjogincom.workers.dev/mcp |
| Also served | `/solidworks/mcp` (earlier connectors); `/mcp/<key>` (a person's private address) | the same |
| OAuth issuer | https://kevos.com | the staging address |
| Protected-resource metadata | `/.well-known/oauth-protected-resource/mcp` | the same, on staging |
| Authorization-server metadata | `/.well-known/oauth-authorization-server` | the same, on staging |
| Who signs people in | KEVOS CAD itself: its accounts, password or Google, consent page, PKCE, refresh tokens (`opensketch/mcpauth.py`, `auth.py`) | the same, with staging's own accounts |

A request to `/mcp` without a token gets KEVOS CAD's own answer:

```
401  WWW-Authenticate: Bearer resource_metadata="https://kevos.com/.well-known/oauth-protected-resource/mcp", scope="opensketch"
```

The AI app follows that pointer to KEVOS CAD's own OAuth. Anything in front of `/mcp` that answers first breaks this:
Cloudflare Access, an MCP Server Portal, a Page Rule, a redirect rule or a login page. The live checks catch it. After
every production deploy, `.github/scripts/kevos-checks.sh` requires that exact challenge and issuer, and fails with
"something in front of /mcp" otherwise.

## The Cloudflare MCP Server Portal on kevos.com: removed

Deleted on 27 Nov 2026 at 13:55 UTC with the owner's approval, together with its Access application
(docs/DNS-MIGRATION.md). What it was, and why it had to go:

Read from the account on 27 Nov 2026 (read only; nothing was changed):

| | |
| --- | --- |
| Portal | name `KEVOS`, id `kevos`, hostname `kevos.com`, no MCP servers attached |
| Its Access application | name `KEVOS`, type `mcp_portal`, id `2a731662-0993-4d31-a6a7-2cef0de82119`, destination the whole host `kevos.com`, no policies |
| Shown in the dashboard | Zero Trust > Access controls > MCP Portals: `KEVOS`, URL https://kevos.com/mcp |

It is not needed and must be **removed before the production DNS cutover** (docs/DNS-MIGRATION.md, step 0). It
conflicts with KEVOS CAD in three ways:

1. **It takes the same address.** Access runs at Cloudflare's edge before the Worker, so AI apps would reach the
   portal and its Cloudflare sign-in, never KEVOS CAD's own OAuth.
2. **It covers the whole host.** Its Access application's destination is `kevos.com` with no path, so it may also put
   a Cloudflare login in front of the website pages, the sign-in pages and the computers' `/v2/` link.
3. **It lets no one through.** It has no Access policies, so the default is to refuse.

**When:** at the production cutover, as the first step, before the Page Rules and records (docs/DNS-MIGRATION.md).
Removing it earlier does no harm, because nothing uses it today. It is left in place for now on the owner's
instruction.

**How:**

1. Zero Trust > Access controls > MCP Portals: delete `KEVOS`.
2. Zero Trust > Access controls > Applications: check that the application `KEVOS` (type MCP portal) is gone too.
   Delete it if it is still listed.

**Leave alone:** the other Access application on the account (`throbbing-block-6c61 - Cloudflare Workers`, a Workers
preview) is unrelated to KEVOS CAD.

**Check:** after the production deploy, the live checks pass, and in particular the MCP check reports KEVOS CAD's own
Bearer challenge.

## Rules

- **No Cloudflare Access in front of KEVOS CAD:** none in front of `/mcp`, `/solidworks/mcp`, `/mcp/<key>`, the OAuth
  paths, `/.well-known/`, `/v2/` or `/mcp/sw/`. The AI apps and the Windows computers authenticate to KEVOS CAD
  itself. Access would break both.
- **Staging is not affected:** it stays on workers.dev, which Access applications on kevos.com do not cover.
- **If Zero Trust is ever wanted for people's browsers** (not for AI apps or computers), it goes on a separate
  hostname, never on kevos.com or its `/mcp`. That would be a new decision and needs a staging test of its own.
