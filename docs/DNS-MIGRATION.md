# kevos.com for KEVOS CAD: the zone, the cutover and rollback

Owner's decisions (27 Nov 2026):
- KEVOS CAD is served at https://kevos.com.
- Every subdomain goes to https://kevos.com.
- KEVOS CAD uses its own MCP endpoint and OAuth (docs/MCP-ENDPOINT.md).

No workflow in this repository changes DNS, rules or zone settings: the changes below were made in the dashboard or
through Cloudflare's API with the owner's approval.

## The zone now (27 Nov 2026, about 14:00 UTC)

| What | State | Changed by |
| --- | --- | --- |
| `kevos.com` | Worker Custom Domain of **`msp`**, a placeholder that answers "Hello from msp!" (Cloudflare's read-only record `AAAA kevos.com 100::`) | owner, 13:42 UTC |
| `A kevos.com 192.0.2.1` placeholder | deleted (the Custom Domain replaced it) | owner |
| `www.kevos.com` | `A 192.0.2.1` proxied, Page Rule `www.kevos.com/*` forwarding 301 to https://kevos.com (active) | owner, 13:43 UTC |
| `work.kevos.com` | `A 192.0.2.1` proxied, Page Rule `work.kevos.com/*` forwarding 301 to https://kevos.com (active) | owner, 13:44 UTC |
| Page Rule `kevos.com/*` (forward to another site) | disabled | owner |
| Every other subdomain | wildcard `A *.kevos.com 192.0.2.1` proxied, and the redirect rule "KEVOS CAD: all subdomains to https://kevos.com" (`http.host ne "kevos.com"`, 301 to `https://kevos.com` + the same path and query) | KEVOS CAD, owner's approval, 13:57 UTC |
| Cloudflare MCP Server Portal `KEVOS` (id `kevos`) and its Access application (`2a731662...`) | deleted | KEVOS CAD, owner's approval, 13:55 UTC |
| Always Use HTTPS | on | KEVOS CAD, owner's approval, 13:53 UTC |
| Email Address Obfuscation | off | KEVOS CAD, owner's approval, 13:53 UTC |
| Browser Integrity Check | on (left as it was) | |
| `cados.kevos.com` | its `A` record is gone (its `_acme-challenge` CNAME and `_fly-ownership` TXT remain) | not KEVOS CAD; between 13:40 and 13:52 UTC |
| `shop.kevos.com` (Payhip), the Proton mail records (MX, DKIM, SPF, DMARC, verification TXT) | unchanged | |

Why shop and mail are not redirected:
- **Not proxied.** They are DNS-only records, so their traffic never passes Cloudflare's rules.
- **Own records win.** A wildcard record never answers for a name that has records of its own.
- **cados.kevos.com** still has records below it (`_acme-challenge.cados`), so the wildcard does not answer for it
  either.

## The cutover (the production deploy, docs/PRODUCTION-DEPLOYMENT.md)

1. **Detach `kevos.com` from `msp`** (Workers & Pages > msp > Settings > Domains & Routes).
   - Wrangler will not attach a hostname that belongs to another Worker.
   - kevos.com answers with an error from this moment until step 2 has passed, so do steps 1 and 2 together.
2. **Deploy production:** Actions > Deploy KEVOS CAD (kevos-cad) > Run workflow, branch `main`, `confirm` = `DEPLOY`.
   - Wrangler attaches the Custom Domain `kevos.com` to `kevos-cad`.
   - `www` and every other subdomain need nothing: they redirect at the edge, so `wrangler.jsonc` lists `kevos.com`
     only.
3. **Check:**
   - https://kevos.com/ shows KEVOS CAD, and https://www.kevos.com/docs goes to https://kevos.com/docs.
   - https://kevos.com/__worker/health answers `"worker":"kevos-cad"`.
   - The live checks passed. In particular, `/mcp` without a token answers KEVOS CAD's own challenge (`401`,
     `Bearer resource_metadata="https://kevos.com/.well-known/oauth-protected-resource/mcp"`), and the OAuth issuer
     is https://kevos.com.
   - An email to an address at kevos.com arrives, and https://shop.kevos.com still opens the shop.
4. **Browser Integrity Check:** if an AI app or the Companion gets a challenge page, add a Configuration Rule that
   turns it off for `/mcp*`, `/solidworks/mcp*`, `/oauth/*`, `/.well-known/*`, `/v2/*` and `/mcp/sw/*` only.

Never put an Access application or an MCP portal back on kevos.com: none in front of `/mcp`, the OAuth paths or `/v2/`.

## Rollback

**A bad release, domain unchanged.** In `cloudflare/mcp`, list the versions and go back to the last good one:

```bash
npx wrangler deployments list -c wrangler.jsonc
```

```bash
npx wrangler rollback <version-id> -c wrangler.jsonc
```

A rollback changes the Worker only. The data in R2 stays as it is: the older server reads the same data folder. Then
revert the bad commit on main through a pull request, so the next deploy does not bring it back.

**Take kevos.com back from KEVOS CAD:**
1. In Workers & Pages > kevos-cad > Domains & Routes, remove `kevos.com`.
2. Add it to `msp` again, or to whatever should answer there.

The redirects of the subdomains need no change. KEVOS CAD keeps running at https://kevos-cad.kevinjogincom.workers.dev,
so computers and AI apps can be pointed there meanwhile.

**Undo the subdomain redirect:**
1. Delete the redirect rule "KEVOS CAD: all subdomains to https://kevos.com" (Rules > Redirect Rules).
2. Delete the wildcard record `*.kevos.com`.

The two Page Rules for `www` and `work` were made by the owner and stay theirs.

**Stop the service without removing anything.** Set the Worker secret `CAD_PAUSED` to `1`. Every page answers 503 and
the server stops after copying its last changes to R2. Set it to `0` to start again.

```bash
npx wrangler secret put CAD_PAUSED -c wrangler.jsonc
```
