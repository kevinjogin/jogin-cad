"""KEVOS CAD: the names, links and shared page parts (head, header, footer, logo) every page uses. The look itself is in
static/ui/kevos-tokens.css (the design tokens) and static/ui/cados.css (this app's components, mapped to those tokens).

The product is KEVOS CAD since 27 Nov 2026 (owner; its earlier names are in CLAUDE.md). The look is kevos.com's: its
paper, ink and accent, one font (Inter Tight), the KEVOS logo's orange K and wordmark. Internal names stay as they were for compatibility (the Python package, OPENSKETCH_* settings, cookies, the
add-in's COM ids, ProgIDs and file names, the MCP tool names, the bridge protocol's KEVOS-* headers, cados.css): only what
people read changed.

KEVOS CAD is an independent product: its legal page, support and downloads are its own (this server's /privacy, /docs
and /download/solidworks, KEVOS_SUPPORT_URL, KEVOS_DOWNLOADS_URL).
"""

from __future__ import annotations

import os
import time
from html import escape

PLATFORM = "KEVOS"
PRODUCT = "KEVOS CAD"
FULL = "KEVOS CAD"
TAGLINE = "AI-powered CAD automation"
HEADLINE = "Turn engineering intent into CAD."
DESCRIPTION = ("KEVOS CAD is an independent AI-powered CAD automation and SOLIDWORKS MCP service. Create, change and "
               "check native parts, assemblies and drawings in plain language.")


def copyright_line() -> str:
    """The copyright line every page carries."""
    return f"\u00a9 {time.gmtime().tm_year} {FULL}. All rights reserved."
# The code is in private GitHub repositories (the owner's decision, 7 Nov 2026): nothing public links there. The
# installer and its checksum are published under the service's own address (/downloads/, served from R2 by the Worker
# kevos-cad: cloudflare/mcp/src/downloads.ts).
INSTALLER_NAME = "KEVOS-CAD-x64.msi"
SERVICE_URL = "https://kevos.com"  # KEVOS CAD's own service (the Worker kevos-cad)


def _url(name: str, default: str) -> str:
    """An https (or http, for a local test) address from a setting; anything else falls back to the default."""
    v = (os.environ.get(name) or "").strip().rstrip("/")
    return v if v.startswith(("https://", "http://")) and " " not in v else default


def support_url() -> str:
    """Where people ask for help: KEVOS_SUPPORT_URL, else this service's troubleshooting guide."""
    return _url("KEVOS_SUPPORT_URL", "/docs#troubleshooting")


def downloads_url() -> str:
    """Where the published installer and its checksum are: KEVOS_DOWNLOADS_URL, else the KEVOS CAD service's own
    /downloads (served by the Worker kevos-cad from R2)."""
    return _url("KEVOS_DOWNLOADS_URL", SERVICE_URL + "/downloads")


def installer_url() -> str:
    """The published installer."""
    return f"{downloads_url()}/{INSTALLER_NAME}"


def checksum_url() -> str:
    """The installer's published SHA-256 (<downloads>/KEVOS-CAD-x64.msi.sha256). Pages link
    /download/solidworks.sha256, which answers for the installer this server gives and else comes here."""
    return f"{downloads_url()}/{INSTALLER_NAME}.sha256"


MARK_TILE = "#f6f5f1"    # the tile (kevos.com's favicon)
MARK_ORANGE = "#d24400"  # the KEVOS logo's orange
# The KEVOS K (kevos.com's favicon outline), straight lines only, in the tile's 32 x 32 units. The add-in and the
# Companion draw the same polygons (solidworks/src/Core/BrandArt.cs KPath).
K_PATH = ("M4.61 20.66L9.31 25.33L27.40 6.67L23.04 6.67L7.95 22.54L7.93 6.67L4.61 6.67Z"
          "M19.53 19.90L23.07 23.55L27.40 23.55L21.62 17.76Z")
# The KEVOS wordmark (kevos.com's official file, with its registered mark), in its own 2069 x 284 units.
WORDMARK_PATH = (
    "M222 199 L222 201 L276 254 L340 254 L254 169 L252 169Z M486 109 L486 155 L725 155 L724 108Z M390 57 L390 197 "
    "L447 253 L749 253 L749 207 L444 206 L443 57Z M11 209 L76 272 L85 272 L343 14 L275 14 L66 223 L65 15 L11 15Z "
    "M1600 13 L1600 99 L1642 140 L1659 154 L1885 155 L1884 205 L1666 205 L1652 209 L1638 216 L1623 227 L1600 252 "
    "L1938 252 L1937 161 L1882 107 L1875 105 L1653 105 L1652 61 L1654 59 L1870 59 L1892 53 L1908 45 L1924 34 L1944 13Z "
    "M1193 57 L1193 197 L1243 246 L1251 252 L1537 252 L1537 67 L1485 15 L1477 12 L1228 12 L1230 16 L1249 35 L1260 43 "
    "L1280 53 L1301 59 L1484 60 L1485 205 L1483 207 L1247 207 L1245 57Z M1175 13 L1124 13 L1111 16 L1094 38 L982 200 "
    "L997 201 L1020 197 L1032 193 L1054 180 L1072 161Z M795 12 L941 272 L1000 273 L854 13 L848 12Z M425 12 L425 14 "
    "L439 29 L457 43 L469 50 L497 59 L749 59 L748 12Z M2000 10 L1980 18 L1968 30 L1962 40 L1959 50 L1959 71 L1966 89 "
    "L1981 104 L2000 112 L2017 112 L2035 105 L2049 92 L2057 75 L2058 53 L2052 34 L2038 19 L2027 13 L2017 10Z M2008 19 "
    "L2020 21 L2032 27 L2042 38 L2048 54 L2048 68 L2042 84 L2030 96 L2015 102 L1998 101 L1986 95 L1974 82 L1969 68 "
    "L1970 49 L1978 34 L1990 24Z M1989 35 L1988 87 L2000 87 L2000 70 L2002 68 L2008 68 L2021 88 L2033 88 L2021 67 "
    "L2029 60 L2031 55 L2031 47 L2029 42 L2025 38 L2016 35Z M2000 45 L2013 44 L2018 48 L2019 53 L2014 59 L2001 60Z")


def mark_svg(cls: str = "kv-mark", size: int = 32) -> str:
    """The KEVOS K on its light tile, drawn inline (the favicon and app icons are the same drawing)."""
    return (f'<svg class="{cls}" width="{size}" height="{size}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">'
            f'<rect width="32" height="32" rx="7" fill="{MARK_TILE}"/><path d="{K_PATH}" fill="{MARK_ORANGE}"/></svg>')


def wordmark_svg(cls: str = "kv-wordmark") -> str:
    """The KEVOS wordmark in the logo's orange."""
    return (f'<svg class="{cls}" viewBox="0 0 2069 284" aria-hidden="true" focusable="false">'
            f'<path fill="{MARK_ORANGE}" fill-rule="evenodd" d="{WORDMARK_PATH}"/></svg>')


def wordmark(href: str = "/") -> str:
    """The KEVOS wordmark and CAD. One link: the product home."""
    return (f'<a class="wordmark" href="{href}" aria-label="{FULL}, home">{wordmark_svg()}'
            f'<span class="kv-cad" aria-hidden="true">CAD</span></a>')


def head(title: str, description: str = DESCRIPTION, *, path: str = "/", index: bool = False, extra: str = "", base: str = "") -> str:
    """<head> for every page: title ("<Page> | KEVOS CAD"), description, sharing cards (absolute when the
    site address is known), icon, fonts and the design system. The canonical address is OPENSKETCH_PUBLIC_URL when it is
    set, so a page served on two host names (OPENSKETCH_ALIAS_HOSTS) names one of them to search engines."""
    base = (os.environ.get("OPENSKETCH_PUBLIC_URL", "").strip() or base or "").rstrip("/")
    img = escape(base + "/ui/og.png")
    full = title if title == FULL or title.endswith("| " + FULL) else f"{title} | {FULL}"
    t, d = escape(full), escape(description)
    robots = "index, follow" if index else "noindex"
    canon = f'<link rel="canonical" href="{escape(base + path)}">' if base and index else ""
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{t}</title>
<meta name="description" content="{d}"><meta name="robots" content="{robots}"><meta name="theme-color" content="#fbfaf7">
<meta name="application-name" content="{FULL}"><meta name="author" content="{FULL}">
<meta property="og:type" content="website"><meta property="og:site_name" content="{FULL}"><meta property="og:title" content="{t}">
<meta property="og:description" content="{d}"><meta property="og:url" content="{escape(base + path)}"><meta property="og:image" content="{img}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="{FULL}: {escape(HEADLINE)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="{t}"><meta name="twitter:description" content="{d}">
<meta name="twitter:image" content="{img}">
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/ui/icon-32.png" type="image/png" sizes="32x32"><link rel="apple-touch-icon" href="/ui/icon-180.png">
<link rel="preload" href="/fonts/inter-tight-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/fonts/fonts.css"><link rel="stylesheet" href="/ui/kevos-tokens.css"><link rel="stylesheet" href="/ui/cados.css">{canon}{extra}</head>"""


_MENU_ICON = ('<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14M3 10h14M3 14h14" '
              'stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>')


# The app's sections: only sections backed by real features (no stored automations: the assistant runs multi-step
# changes with sw_batch).
APP_NAV = [("/dashboard", "Home", "home"), ("/assistant", "CAD Assistant", "assistant"), ("/solidworks", "SOLIDWORKS", "solidworks"),
           ("/tools", "Tools", "tools"), ("/history", "History", "history"), ("/settings", "Settings", "settings")]


def header(active: str = "", signed_in: bool = False, *, app: bool = False, user: str = "", sign_out: bool = True,
           admin: bool = False) -> str:
    """The site header. Product pages: product links, Sign in or Dashboard. App pages: the sections, the person and
    Sign out."""
    def a(href, label, key=""):
        cur = ' aria-current="page"' if key and key == active else ""
        return f'<a href="{href}"{cur}>{label}</a>'

    if app:
        links = [a(h, label, key) for h, label, key in APP_NAV] + ([a("/admin", "Admin", "admin")] if admin else [])
        end = (f'<span class="nav-user hide-sm" id="who">{escape(user)}</span>'
               + ('<a class="btn btn-secondary btn-sm hide-sm" href="/logout" id="signout">Sign out</a>' if sign_out else ""))
        menu_end = '<a class="btn btn-secondary btn-block" href="/logout">Sign out</a>' if sign_out else ""
    else:
        links = [a("/overview#product", "Product", "product"), a("/overview#how", "How it works"), a("/overview#integrations", "Integrations"),
                 a("/overview#download", "Download"), a("/docs", "Documentation", "docs")]
        end = ('<a class="btn btn-primary btn-sm" href="/dashboard">Dashboard</a>' if signed_in else
               '<a class="btn btn-ghost btn-sm hide-sm" href="/login">Sign in</a>'
               '<a class="btn btn-primary btn-sm" href="/dashboard">Get started</a>')
        menu_end = "" if signed_in else '<a class="btn btn-secondary btn-block" href="/login">Sign in</a>'
    menu = (f'<details class="menu"><summary aria-label="Menu">{_MENU_ICON}</summary><nav class="menu-panel" aria-label="Menu">'
            + "".join(links) + menu_end + "</nav></details>")
    return (f'<a class="skip" href="#main">Skip to content</a><header class="site-header{" app-header" if app else ""}"><div class="container">'
            f'{wordmark("/dashboard" if app else "/")}<nav class="nav" aria-label="{PRODUCT if app else "Main"}">{"".join(links)}</nav>'
            f'<div class="nav-end">{end}{menu}</div></div></header>')


def legal_links() -> str:
    """KEVOS CAD's privacy notice (this server's /privacy)."""
    return '<a href="/privacy">Privacy</a>'


def app_footer() -> str:
    """The app's short footer: the product, its documentation, privacy and support."""
    return (f'<footer class="app-footer"><div class="container"><span>{copyright_line()}</span>'
            f'<nav aria-label="{FULL}"><a href="/docs">Documentation</a>'
            f'{legal_links()}<a href="{escape(support_url())}" rel="noopener">Support</a></nav></div></footer>')


def footer() -> str:
    return f"""<footer class="site-footer"><div class="container"><div class="footer-grid">
<div class="footer-brand">{wordmark()}<p>{escape(DESCRIPTION)}</p></div>
<div><h4>Product</h4><ul><li><a href="/overview#product">Overview</a></li><li><a href="/overview#how">How it works</a></li>
<li><a href="/overview#integrations">Integrations</a></li><li><a href="/overview#security">Security</a></li></ul></div>
<div><h4>Resources</h4><ul><li><a href="/docs">Documentation</a></li><li><a href="/docs#troubleshooting">Troubleshooting</a></li>
<li><a href="/download/solidworks">Download for SOLIDWORKS</a></li><li><a href="/download/solidworks.sha256">Installer checksum</a></li><li><a href="{escape(support_url())}" rel="noopener">Support</a></li></ul></div></div>
<div class="footer-base"><span>{copyright_line()}</span>
<nav class="footer-legal" aria-label="Legal">{legal_links()}</nav></div></div></footer>"""


MENU_SCRIPT = """<script>
document.addEventListener('click', (e) => { document.querySelectorAll('details.menu[open], details.menu-eco[open]').forEach((d) => { if (!d.contains(e.target)) d.removeAttribute('open'); }); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('details.menu[open], details.menu-eco[open]').forEach((d) => d.removeAttribute('open')); });
</script>"""


def icon(name: str) -> str:
    """Small line icons (24 x 24, stroke): no icon font, no emoji."""
    p = {
        "spark": '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
        "chat": '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9.5h8M8 12.5h5"/>',
        "folder": '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>',
        "monitor": '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>',
        "bolt": '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
        "link": '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
        "shield": '<path d="M12 3 5 6v5.5c0 4.2 2.9 7.9 7 9.5 4.1-1.6 7-5.3 7-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
        "key": '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l2 2M15 8l2 2"/>',
        "arrow-up": '<path d="M12 19V5M6 11l6-6 6 6"/>',
        "check-circle": '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.5 2.5L16 9.5"/>',
        "hand": '<path d="M8 11V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v7c0 4-2.5 7-6.5 7S5 17.5 4 15l-1.5-3.5a1.5 1.5 0 0 1 2.6-1.4L8 13"/>',
        "eye": '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
        "download": '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
        "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
        "check": '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    }[name]
    return (f'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" '
            f'stroke-linejoin="round" aria-hidden="true">{p}</svg>')
