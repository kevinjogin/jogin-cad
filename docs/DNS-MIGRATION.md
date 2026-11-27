# Moving kevos.com to KEVOS CAD, and rolling back

The owner does this by hand in the Cloudflare dashboard, once staging has passed (docs/STAGING.md). No workflow and no
script in this repository changes DNS records or Page Rules.

## Today (read from the account on 27 Nov 2026)

kevos.com and www.kevos.com have no website of their own. Two Page Rules send every visitor to another site, and two
placeholder records exist only so the Page Rules have something to act on:

| Kind | Name | Value | Id |
| --- | --- | --- | --- |
| A record, proxied | `kevos.com` | 192.0.2.1 (placeholder) | `709eab8249551f13ad230065242aaee3` |
| A record, proxied | `www.kevos.com` | 192.0.2.1 (placeholder) | `09c90c2bae19e3e30de9c12098661937` |
| Page Rule, priority 2, active | `kevos.com/*` | forward 301 to `https://bizomat.ai/` | `0ac93986182aed53791c8b530212170c` |
| Page Rule, priority 1, active | `www.kevos.com/*` | forward 301 to `https://bizomat.ai/` | `c86d9c97b55ce1f57ba37e5908456894` |

Page Rules run before Workers. While these two are active, no visitor reaches KEVOS CAD at kevos.com.

## The four changes, in this order

1. **Turn off** (do not delete) the Page Rule `www.kevos.com/*` (id `c86d9c97...`).
2. **Turn off** (do not delete) the Page Rule `kevos.com/*` (id `0ac93986...`).
   Turned off, they stay in the list, so a rollback is one switch each.
3. **Delete** the A record `kevos.com` 192.0.2.1 (id `709eab82...`).
4. **Delete** the A record `www.kevos.com` 192.0.2.1 (id `09c90c2b...`).
   A Worker Custom Domain cannot be added while another record has the same name.

Then deploy production (`.github/workflows/kevos-deploy.yml`, confirm `DEPLOY`). `wrangler deploy` adds the Custom
Domains `kevos.com` and `www.kevos.com` to the Worker `kevos-cad` (wrangler.jsonc `routes`). Cloudflare makes their
DNS records and certificates itself.

From step 1 until the deploy has passed, kevos.com and www answer with errors, so do the steps together, at a quiet time.
Turning the Page Rules off also ends the forward of kevos.com to the other site; that is the owner's business decision.

## Keep exactly as they are

| Name | Kind | Why |
| --- | --- | --- |
| `cados.kevos.com` A 66.241.125.206, `_acme-challenge.cados.kevos.com` CNAME, `_fly-ownership.cados.kevos.com` TXT | BIZOMAT's Fly app and its certificate | Never touched by KEVOS CAD |
| Page Rule `work.kevos.com/*` (forward to another site) | BIZOMAT | Never touched |
| `kevos.com` MX `mail.protonmail.ch` and `mailsec.protonmail.ch` | Proton mail | Email keeps working |
| `protonmail._domainkey`, `protonmail2._domainkey`, `protonmail3._domainkey` CNAMEs | Proton DKIM | Email signing |
| `kevos.com` TXT SPF, Proton verification and Google site verification; `_dmarc.kevos.com` TXT | Mail and ownership | Unchanged |
| `shop.kevos.com` CNAME `domains.payhip.com` | Shop | Unchanged |

Custom Domains never change MX or TXT records, so email is not affected.

## Check after the deploy

- https://kevos.com/ shows the KEVOS CAD page; https://www.kevos.com/ goes to it.
- https://kevos.com/__worker/health answers `"worker":"kevos-cad"`.
- The deploy workflow's live checks passed.
- Send one email to an address at kevos.com: it arrives.
- `cados.kevos.com` still answers as before.

## Rollback

**A bad release, domain unchanged.** In `cloudflare/mcp`, list the versions and go back to the last good one:

```bash
npx wrangler deployments list -c wrangler.jsonc
```

```bash
npx wrangler rollback <version-id> -c wrangler.jsonc
```

A rollback changes the code only. The data in R2 stays as it is: the older server reads the same data folder. Then
revert the bad commit on main through a pull request, so the next deploy does not bring it back.

**Undo the domain move** (back to the forward to the other site), in this order:

1. Remove the Custom Domains `kevos.com` and `www.kevos.com` from the Worker `kevos-cad`: dashboard, Workers & Pages >
   kevos-cad > Settings > Domains & Routes.
2. Add back the A record `kevos.com` 192.0.2.1, proxied.
3. Add back the A record `www.kevos.com` 192.0.2.1, proxied.
4. Turn on the Page Rule `kevos.com/*`.
5. Turn on the Page Rule `www.kevos.com/*`.

The KEVOS CAD Worker keeps running at https://kevos-cad.kevinjogincom.workers.dev, so computers and AI apps can be
pointed there while the domain is sorted out.

**Stop the service without removing anything.** Set the Worker secret `CAD_PAUSED` to `1`. Every page answers 503 and
the server stops after copying its last changes to R2. Set it to `0` to start again.

```bash
npx wrangler secret put CAD_PAUSED -c wrangler.jsonc
```
