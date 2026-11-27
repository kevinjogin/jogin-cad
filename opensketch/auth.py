"""Sign-in for the whole site, and the secret address of the MCP endpoint.

Three modes:
- accounts: at least one account exists (accounts.py). Every page, API call and MCP request needs a signed-in person
  (email + password, Google or BIZOMAT, server-side sessions; AI apps sign in with OAuth, mcpauth.py). The owner adds or
  invites people, or turns on open sign-up.
- setup: no account yet on a server others can reach (a public address is set, or the request did not come from
  this machine). Only the setup page works: the first person to create an account there becomes the owner. Nothing
  else (pages, APIs, MCP, pairing) answers until then. There is no server password.
- open: no account yet and the request comes from this machine itself (a server for one person on their own PC,
  started without a public address). Creating the owner account (/setup) turns sign-in on.

The private MCP address is /mcp/<token> (for AI apps that cannot sign in; the others use /mcp with OAuth, mcpauth.py):
the address itself is the key. The server owner keeps the server-wide token from before accounts (from a random secret kept in the data folder,
or set directly with OPENSKETCH_MCP_TOKEN; servers that were once started with the old OPENSKETCH_PASSWORD keep the
address derived from it, so connectors added then keep working). Every other person's token is keyed by the data
folder's random secret (data_secret) and a counter. A new address (New address on the home page, or a password change) bumps
the counter; the owner's first new address leaves the server-wide token too.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import asyncio
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, quote, urlencode

COOKIE = "opensketch_session"
ACCOUNT_COOKIE = "opensketch_user"
PUBLIC_FILES = ("/favicon.svg", "/favicon.ico")
PUBLIC_DIRS = ("/fonts/", "/ui/")  # the self-hosted fonts and the design system (CSS, icons): no data, needed by every page
PUBLIC_PAGES = ("/overview", "/docs")  # the product page and the documentation: no data, for everyone (the installer download needs sign-in)


def _legacy_password() -> str:
    """The old server password (OPENSKETCH_PASSWORD). Nothing asks for it any more. When a server still has it set,
    it only (1) keeps the owner's old private MCP address working (its seed) and (2) marks the server as one others
    can reach, so it waits in setup mode rather than open mode while it has no account."""
    return os.environ.get("OPENSKETCH_PASSWORD", "")


def _base_secret() -> bytes:
    if _legacy_password():
        return _legacy_password().encode()
    from . import store
    p = store.data_dir() / "secret"
    if not p.exists():
        p.write_text(secrets.token_hex(32))
        p.chmod(0o600)
    return p.read_text().strip().encode()


def _mac(label: str, n: int) -> str:
    return hmac.new(_base_secret(), label.encode(), hashlib.sha256).hexdigest()[:n]


_secrets: dict[str, bytes] = {}  # data folder -> its secret.keys (read once: every MCP and SOLIDWORKS call needs it)


def data_secret(label: str) -> bytes:
    """A key from a random secret kept in the data folder, never from the server password (a short password
    must not be guessable offline from a signed link or cookie)."""
    from . import store
    p = store.data_dir() / "secret.keys"
    base = _secrets.get(str(p))
    if base is None or not p.exists():
        if not p.exists():
            tmp = p.with_name(p.name + f".{secrets.token_hex(4)}.tmp")
            tmp.write_text(secrets.token_hex(32))
            tmp.chmod(0o600)
            try:
                os.link(tmp, p)  # first writer wins
            except FileExistsError:
                pass
            finally:
                tmp.unlink()
        base = _secrets[str(p)] = p.read_text().strip().encode()
    return hmac.new(base, label.encode(), hashlib.sha256).digest()


def _eq(a, b) -> bool:
    """Constant-time comparison that never raises (non-ASCII text in a URL is just a mismatch)."""
    return hmac.compare_digest(str(a or "").encode("utf-8", "replace"), str(b or "").encode("utf-8", "replace"))


def mcp_token() -> str:
    return os.environ.get("OPENSKETCH_MCP_TOKEN") or _mac("mcp", 32)


def check_token(token: str, scope=None) -> bool:
    return resolve_mcp(token, scope)[0]


def _person_token(user_id: str, n: int) -> str:
    return hmac.new(data_secret("mcp-address"), f"{user_id}:{n}".encode(), hashlib.sha256).hexdigest()[:32]


def mcp_token_for(user: dict | None) -> str:
    """The private connector address key for one person, which only reaches that person's own SOLIDWORKS link. The
    server owner (and a server without accounts) keeps the server-wide address until they ask for a new one, so a
    connector added before accounts keeps working."""
    from . import accounts
    if user is None or user.get("legacy"):
        return mcp_token()
    n = accounts.mcp_counter(user["id"])
    if user.get("role") == "owner" and n == 0:
        return mcp_token()
    return _person_token(user["id"], n)


def _address_index(data: dict) -> dict:
    """sha256(private address key) -> account id, for every account that has its own key."""
    out = {}
    for u in data["users"]:
        n = int(u.get("mcp_n", 0))
        if u["role"] == "owner" and n == 0:
            continue  # the server-wide key
        out[hashlib.sha256(_person_token(u["id"], n).encode()).hexdigest()] = u["id"]
    return out


def resolve_mcp(token: str, scope=None) -> tuple[bool, dict | None]:
    """(valid, person) for an MCP address key. The server-wide key acts as the server owner once accounts
    exist (until the owner makes a new address); None as the person means no accounts (everything is shared).
    A lookup by the key's hash: no work per account on a request (anyone can send one)."""
    if not token or len(token) > 200:
        return False, None
    from . import accounts
    owner = accounts.owner()
    if owner is None and not accounts.any_users() and mode(scope) != "open":
        return False, None  # setup mode: no AI app until someone owns this server
    if (owner is None or accounts.mcp_counter(owner["id"]) == 0) and _eq(token, mcp_token()):
        return True, owner
    uid = accounts.derived("mcp-addresses", _address_index).get(hashlib.sha256(token.encode()).hexdigest())
    if uid:
        user = accounts.get(uid)
        if user:
            return True, user
    return False, None


def public_url(headers: dict | None = None) -> str:
    """Address the server is reached at: OPENSKETCH_PUBLIC_URL, or the request's own host."""
    env = os.environ.get("OPENSKETCH_PUBLIC_URL", "").rstrip("/")
    if env:
        return env
    if headers:
        host = headers.get("x-forwarded-host") or headers.get("host")
        proto = headers.get("x-forwarded-proto") or "http"
        if host:
            return f"{proto}://{host}"
    return "http://127.0.0.1:8000"


def _headers(scope) -> dict:
    return {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}




FORWARDED = ("x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "fly-client-ip", "true-client-ip")


def reachable_by_others() -> bool:
    """A server set up to be reached from elsewhere: a public address (OPENSKETCH_PUBLIC_URL, set on Fly and for a
    tunnel; not one on this machine), OPENSKETCH_REQUIRE_SIGNIN, or the old OPENSKETCH_PASSWORD still set."""
    from urllib.parse import urlsplit
    url = os.environ.get("OPENSKETCH_PUBLIC_URL", "")
    public = bool(url) and (urlsplit(url).hostname or "") not in ("127.0.0.1", "::1", "localhost")
    return bool(public or os.environ.get("OPENSKETCH_REQUIRE_SIGNIN") or _legacy_password())


LOOPBACK = ("127.0.0.1", "::1", "localhost")


def _host_name(value: str) -> str:
    """The host of a Host header or an Origin, without scheme, port or IPv6 brackets."""
    from urllib.parse import urlsplit
    v = (value or "").strip().lower()
    return (urlsplit(v if "://" in v else "//" + v).hostname or "") if v else ""


def is_local(scope) -> bool:
    """The request came from this machine itself, from a program or a page on this machine: a loopback client, no
    forwarding header (proxies and tunnels add one), a loopback Host (a DNS-rebinding page has its own name there) and
    no Origin of another site (a page elsewhere fetching this server). The in-process test client is "testclient"
    talking to "testserver", names no network request can carry together."""
    if not scope:
        return False
    client = (scope.get("client") or ("",))[0] or ""
    h = _headers(scope)
    if any(k in h for k in FORWARDED):
        return False
    test = client == "testclient"
    if client not in LOOPBACK and not test:
        return False
    if _host_name(h.get("host", "")) not in LOOPBACK + (("testserver",) if test else ()):
        return False
    origin = h.get("origin", "")
    return not origin or _host_name(origin) in LOOPBACK + (("testserver",) if test else ())


def mode(scope=None) -> str:
    """accounts, setup or open (see the top of this file). Open needs a request from this machine itself, so a call
    without the request (scope) never gets it: it reads setup."""
    from . import accounts
    if accounts.any_users():
        return "accounts"
    if reachable_by_others() or not is_local(scope):
        return "setup"
    return "open"


def _cookie(scope, name: str) -> str:
    c = SimpleCookie()
    try:
        c.load(_headers(scope).get("cookie", ""))
    except Exception:
        return ""
    v = c.get(name)
    return v.value if v else ""


def current_user(scope, m: str | None = None) -> dict | None:
    """The signed-in person, or None. In password mode the old password cookie stands for the server."""
    from . import accounts
    m = m or mode(scope)
    if m == "accounts":
        return accounts.session_user(_cookie(scope, ACCOUNT_COOKIE))
    return None


def _signed_in_quietly(scope) -> bool:
    """For the public pages' header (Sign in or Dashboard): never fails, never opens anything."""
    try:
        return mode(scope) == "open" or current_user(scope) is not None
    except Exception:
        return False


def logged_in(scope) -> bool:
    return mode(scope) == "open" or current_user(scope) is not None


# ---------------------------------------------------------------- pages

# Sign-in pages: the design system (static/ui/bizomat-tokens.css, static/ui/cados.css): a product panel on the left,
# the form on the right, with "JOGIN CAD" over each form so people know what they sign in to.
def _auth_html(form: str) -> str:
    """The page around a sign-in form; a str.format template ({doctitle}, {title}, {pitch} and the form's own fields)."""
    from . import brand
    aside = (f'<aside class="auth-aside">{brand.wordmark()}<div class="auth-pitch"><h2>{{pitch}}</h2>'
             '<p>Connect your AI assistant to SOLIDWORKS on your own computer.</p><ul class="auth-points">'
             '<li>Native, editable SOLIDWORKS features</li><li>Every sketch solved and every feature checked before it is built</li>'
             '<li>You approve each assistant and each computer</li></ul></div>'
             '<div class="fine"><a href="/docs">Documentation</a><a href="/privacy">Privacy</a>'
             f'<span>{brand.copyright_line()}</span></div></aside>')
    top = f'<div class="auth-top">{brand.wordmark()}<a class="small" href="/docs">Help</a></div>'
    head = brand.head("__TITLE__").replace("{", "{{").replace("}", "}}").replace("__TITLE__", "{doctitle}")
    return f'{head}<body><div class="auth">{aside}{top}<main class="auth-main" id="main">{form}</main></div></body></html>'


FORM = ('<form class="auth-card" method="post" action="{action}" autocomplete="on"><span class="eyebrow">JOGIN CAD</span>'
        '<h1>{title}</h1><p class="sub">{sub}</p>{top}<input type="hidden" name="next" value="{next}">{fields}{error}'
        '<button type="submit">{button}</button>{links}</form>')
_templates: dict[tuple, str] = {}  # (BIZOMAT_SITE_URL, OPENSKETCH_PUBLIC_URL) -> the page template


def page_template() -> str:
    """The sign-in page template, made once for each pair of the settings it shows (read when a page is made)."""
    from . import brand
    key = (brand.site_url(), os.environ.get("OPENSKETCH_PUBLIC_URL", ""))
    t = _templates.get(key)
    if t is None:
        t = _templates[key] = _auth_html(FORM)
    return t


def consent_page(app_name: str, redirect_uri: str, user: dict | None, req: str, app_host: str = "",
                 companies: list[dict] | None = None) -> bytes:
    """Allow / Cancel for an AI app that wants to use this person's JOGIN CAD (mcpauth.py). companies: inside
    BIZOMAT ERP (erplink.py) the companies where the person works with JOGIN CAD; the connection is bound to the
    one chosen here and works only with that company's computers."""
    from urllib.parse import urlsplit
    u = urlsplit(redirect_uri)
    host = u.hostname or (u.scheme + "://")
    local = (u.hostname or "") in ("localhost", "127.0.0.1", "::1") or u.scheme not in ("http", "https")
    name = _esc(app_name)
    who = (f'<b>{_esc(user.get("name") or "")}</b> ({_esc(user.get("email") or "")})' if user and not user.get("legacy")
           else "<b>this server</b>")
    can = ('Work in SOLIDWORKS on your computers through JOGIN CAD', 'Create and change parts, assemblies and drawings',
           'Import, measure, preview and export your models')
    top = (f'<ul class="can">{"".join(f"<li>{c}</li>" for c in can)}</ul>'
           f'<div class="note">Signed in as {who}. Not you? <a href="/logout">Sign out</a></div>'
           f'<div class="note">You return to <b>{_esc(host)}</b> after this.'
           + (" That is an app on this computer: allow it only if you just started connecting it." if local else "")
           + '</div>')
    fields = [f'<input type="hidden" name="req" value="{_esc(req)}">']
    if companies:
        if len(companies) == 1:
            c = companies[0]
            fields.append(f'<input type="hidden" name="company" value="{_esc(c["id"])}">')
            top += f'<div class="note">It will work in <b>{_esc(c.get("name") or "")}</b>, with that company\'s computers only.</div>'
        else:
            opts = "".join(f'<option value="{_esc(c["id"])}">{_esc(c.get("name") or c["id"])}</option>' for c in companies)
            fields.append('<label for="company">Company it works in</label>'
                          f'<select id="company" name="company" required><option value="">Choose a company</option>{opts}</select>'
                          '<div class="note">It works with that company\'s computers only. To use it in another company, connect it again.</div>')
    links = ('<button type="submit" name="action" value="deny" class="ghost">Cancel</button>'
             '<div class="note center">You can disconnect it at any time on your JOGIN CAD dashboard.</div>')
    sub = f"{name} wants to use JOGIN CAD to work in SOLIDWORKS for you." + (f" Its details come from <b>{_esc(app_host)}</b>." if app_host else "")
    return _page(f"Connect {name}", sub, "/oauth/authorize", fields,
                 "Allow", "/", "", links, top)


def notice_page(title: str, sub: str, message: str = "", button: str = "Go to JOGIN CAD", href: str = "/") -> bytes:
    """A page with one message and a way on (no form to fill)."""
    page = _page(title, sub, "/", [], button, "/", message)
    return page.replace(b'method="post" action="/"', f'method="get" action="{_esc(href)}"'.encode()).replace(
        b'<input type="hidden" name="next" value="/">', b"")


def oauth_problem_page(message: str) -> bytes:
    page = _page("Could not connect", "Your AI assistant sent a sign-in request that JOGIN CAD cannot accept.", "/", [],
                 "Go to JOGIN CAD", "/", message)
    return page.replace(b'method="post" action="/"', b'method="get" action="/"').replace(b'<input type="hidden" name="next" value="/">', b"")


# Privacy notice: public (Google requires one before a sign-in app can be used by anyone), about this service.
PRIVACY_BODY = """<main id="main"><div class="doc-hero"><div class="container"><span class="eyebrow">Legal</span><h1>Privacy</h1>
<p>What JOGIN CAD keeps about you, why, and who else sees it. Last updated 20 November 2026.</p></div></div>
<div class="container doc-layout"><nav class="toc" aria-label="On this page"><h4>On this page</h4><ol>
<li><a href="#summary">Summary</a></li><li><a href="#kept">What is kept</a></li><!--bizomat--><li><a href="#bizomat">Sign in with BIZOMAT</a></li><li><a href="#erp">BIZOMAT ERP</a></li><!--/bizomat--><li><a href="#google">Sign in with Google</a></li>
<li><a href="#ai">AI assistants</a></li><li><a href="#who">Who can see your work</a></li><li><a href="#delete">Deleting your data</a></li>
<li><a href="#changes">Changes</a></li></ol></nav><article class="prose">
<section id="summary"><h2>Summary</h2>
<p>JOGIN CAD (called CADOS until November 2026, then BIZOMAT CAD Automation) connects your AI assistant (Claude, ChatGPT and others) to
SOLIDWORKS on your own computer, through its add-in and the Companion app. This service keeps only what it needs to sign
you in, know your computers and pass work between your assistant and SOLIDWORKS. Nothing is sold, used for advertising or
tracked across other sites. This notice covers this service only.<!--bizomat--> When you sign in with BIZOMAT or work in
BIZOMAT ERP, BIZOMAT's own <a href="__PLATFORM_PRIVACY__" rel="noopener">privacy notice</a> covers what it keeps.<!--/bizomat--></p></section>
<section id="kept"><h2>What is kept</h2><ul>
<li><b>Your account:</b> your name, your email address, and a password (stored only as a one-way hash), the ID of the
BIZOMAT account or the ID of the Google account you sign in with.</li>
<li><b>Your connections:</b> the AI assistants you connected (their name and sign-in tokens, stored only as one-way hashes)
and your add-in key, so SOLIDWORKS on your computer can reach your account.</li>
<li><b>Your computers:</b> the name you gave each paired computer, its Windows computer name and version, the public half of
its key, and when it was last seen.</li>
<li><b>A record of commands:</b> for each command sent to one of your computers, which tool and assistant sent it, when,
its status and its result. The command's details are kept only as a fingerprint (a hash).</li>
<li><b>Sign-in sessions:</b> a random token in a cookie, so you stay signed in. A second, short-lived cookie protects the
BIZOMAT or Google sign-in step and is removed after it.</li>
<li><b>Work in passing:</b> while your assistant works, the commands it sends and the shapes SOLIDWORKS sends back (for
example a STEP copy of a part, to measure and check it) pass through this service. They are held in memory or for a short
time to do that work, then dropped. Files you upload for import are deleted once imported, or after 30 minutes. Your
SOLIDWORKS files are saved on your computer.</li></ul>
<p>These pages load nothing from other sites: the fonts and pictures come from this service, so opening them tells no one
else that you visited.</p></section>
<!--bizomat--><section id="bizomat"><h2>Sign in with BIZOMAT</h2>
<p>If you choose Continue with BIZOMAT, you sign in on bizomat.ai with your BIZOMAT account and confirm that JOGIN CAD
may use it. BIZOMAT then tells this service your BIZOMAT account ID, your name, your email address, whether that address
is confirmed, and the BIZOMAT companies you belong to.</p>
<p>This service uses it only to sign you in and to link the sign-in to your account. It keeps the BIZOMAT account ID with
your account, and your name and email address as your account's own. It does not keep your companies. It does not sell or
share it, use it for advertising, or use it to train AI models. BIZOMAT's own privacy notice covers what BIZOMAT keeps.</p></section>
<section id="erp"><h2>BIZOMAT ERP</h2>
<p>When this service is connected to BIZOMAT, it reports the status of your JOGIN CAD to BIZOMAT ERP every few
minutes, so you can see it there with your company's other tools. It reports only an account whose email address is
confirmed: the owner's own, or one confirmed by a BIZOMAT or Google sign-in.</p>
<p>The report has your email address and, if you signed in with BIZOMAT, your BIZOMAT account ID. It lists your computers
(the name you gave each, whether it is online, the SOLIDWORKS version and state, the add-in version and when it was last
seen), your last few commands (an ID, the tool, its status and when) and your connected AI assistants (their name and when
they were connected and last used). It never has a password, key or token, a file name or path, or anything from your
models.</p>
<p>BIZOMAT ERP shows it to you and, in a company you belong to on BIZOMAT, to that company's owner and administrators.
When your account is removed here, the report is withdrawn.</p>
<p>Where your company uses JOGIN CAD inside BIZOMAT ERP, this service also tells BIZOMAT ERP once a minute which of
its accounts exist, how many computers, commands and AI connections each has, and each finished command (its ID, the tool,
its status, when, how long it took and the error message, if any), so the ERP can show your company's CAD work and its
history. Inside the ERP each computer, AI connection, command and export belongs to one company, and BIZOMAT ERP decides
who in that company sees it: by default the owner, administrators and managers see everyone's, employees their own. Nobody
but you sees the name of the file open in SOLIDWORKS on your computer. An export you save to a product is copied into
BIZOMAT ERP as an engineering document; other exports stay here for one hour.</p>
<p>In BIZOMAT ERP you can also see and renew your own private connector address and add-in key, and download the add-in
package. BIZOMAT ERP passes them to your browser and keeps neither; nobody else sees your keys. While JOGIN CAD is
used inside BIZOMAT ERP, this service's own pages open there instead; this notice stays here.</p>
<p>This server, in Amsterdam, the Netherlands, also scans company registration documents that BIZOMAT ERP's companies
upload for verification: it fetches one document at a time from BIZOMAT ERP over an encrypted connection, scans it for
malware with ClamAV in a private temporary folder, tells BIZOMAT ERP the result and deletes the document straight away.
Nothing from the document is kept or logged here.</p></section><!--/bizomat-->
<section id="google"><h2>Sign in with Google</h2>
<p>If you choose Continue with Google, Google tells this service your name, your email address, whether that address is
verified, your Google account ID and, for work accounts, your organisation's domain. It asks for nothing else: no access to
your Gmail, Drive, contacts or anything else in your Google account.</p>
<p>This information is used only to sign you in and to link the sign-in to your account. It is stored with your
account. It is not sold, not shared, not used for advertising and not used to train AI models. You can remove the link at any time in
your Google account settings (Security, Third-party connections).</p></section>
<section id="ai"><h2>AI assistants</h2>
<p>JOGIN CAD runs no AI of its own. The assistant you connect sees what its tools return to it (feature lists,
measurements, preview images of your SOLIDWORKS model), under that assistant's own privacy terms. It can only do what the
tools allow, only while you keep it connected, and only with the computers paired to your account.</p></section>
<section id="who"><h2>Who can see your work</h2>
<p>Only you and the assistants you connect. The status report to BIZOMAT ERP (above) shows your computers, commands and
assistants, never your models. The people who run this service can technically reach the data stored on it, as with
any online service.</p></section>
<section id="delete"><h2>Deleting your data</h2>
<p>Disconnect assistants, remove computers or make a new add-in key on your dashboard. To close your account and remove
your sign-in details, ask your administrator or the person who invited you.</p></section>
<section id="changes"><h2>Changes</h2><p>If this notice changes, the date at the top changes with it.</p></section>
</article></div></main>"""


def privacy_page(signed_in: bool = False, base: str = "") -> bytes:
    from . import brand
    body = brand.without_integrations(PRIVACY_BODY.replace("__PLATFORM_PRIVACY__", _esc(brand.site_url() + "/privacy/")))
    return (brand.head("Privacy", "How JOGIN CAD handles your account, your computers and your work.",
                       path="/privacy", index=True, base=base)
            + "<body>" + brand.header("", signed_in) + body + brand.footer() + brand.MENU_SCRIPT + "</body></html>").encode()


def _field(name: str, label: str, kind: str = "text", auto: str = "", focus: bool = False, value: str = "", note: str = "",
           invalid: bool = False) -> str:
    """A labelled input; its note and (when invalid) the page's error are read out with it (aria-describedby)."""
    described = " ".join(x for x in ((f"{name}-note" if note else ""), ("err" if invalid else "")) if x)
    return (f'<label for="{name}">{label}</label><input id="{name}" name="{name}" type="{kind}" autocomplete="{auto}"'
            f' value="{_esc(value)}"{" autofocus" if focus else ""} required'
            + (f' aria-describedby="{described}"' if described else "") + (' aria-invalid="true"' if invalid else "") + '>'
            + (f'<div class="note" id="{name}-note">{note}</div>' if note else ""))


GOOGLE_G = ('<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.4 30.2 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.8 6C12.4 13.7 17.7 9.5 24 9.5z"/>'
            '<path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.5 5.8c4.4-4.1 7.1-10.1 7.1-17.5z"/>'
            '<path fill="#FBBC05" d="M10.5 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.2.8-4.7l-7.8-6C1 16.6 0 20.2 0 24s1 7.4 2.7 10.7l7.8-6z"/>'
            '<path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.5-5.8c-2.1 1.4-4.8 2.3-8.4 2.3-6.3 0-11.6-4.2-13.5-10l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg>')


def _bizomat_b() -> str:
    """The BIZOMAT mark (the B and its teal arrow on the navy tile), 18 px, for the sign-in button."""
    from . import bizomat_brand as bz
    return (f'<svg width="18" height="18" viewBox="0 0 {bz.MARK_SIZE} {bz.MARK_SIZE}" aria-hidden="true" focusable="false">'
            f'<rect width="{bz.MARK_SIZE}" height="{bz.MARK_SIZE}" rx="{bz.MARK_RADIUS}" fill="{bz.NAVY}"/>'
            f'<g transform="{bz.MARK_TRANSFORM}"><path fill="#ffffff" fill-rule="evenodd" d="{bz.B_PATH}"/>'
            f'<path fill="{bz.TEAL_MARK}" d="{bz.ARROW_PATH}"/></g></svg>')


def _google_block(nxt: str = "/", invite: str = "", verb: str = "Continue") -> str:
    """The sign-in buttons that are turned on ("<verb> with BIZOMAT", "<verb> with Google"), then "or with email";
    nothing when neither is on."""
    from . import bizomat_id, oauth
    q = urlencode({k: v for k, v in (("next", nxt), ("invite", invite)) if v and v != "/"})
    q = "?" + q if q else ""
    out = ""
    if bizomat_id.enabled():
        out += f'<a class="gbtn" href="/auth/bizomat{q}">{_bizomat_b()}<span>{verb} with BIZOMAT</span></a>'
    if oauth.enabled():
        out += f'<a class="gbtn" href="/auth/google{q}">{GOOGLE_G}<span>{verb} with Google</span></a>'
    return out + '<div class="or">or with email</div>' if out else ""


PITCH = "Turn engineering intent into CAD."


def _page(title, sub, action, fields, button, nxt="/", error="", links="", top="", pitch=PITCH, doctitle="") -> bytes:
    return page_template().format(doctitle=doctitle or title, title=title, sub=sub, action=action, fields="".join(fields),
                                  button=button, next=_esc(nxt), top=top, pitch=pitch,
                       error=f'<div class="err" id="err" role="alert">{_esc(error)}</div>' if error else "", links=links).encode()


def _login_page(nxt, error="", email=""):
    from . import accounts
    forgot = '<span class="note">Forgot your password? Ask your administrator.</span>'
    signup = '<a href="/signup">Create an account</a>' if accounts.settings()["open_signup"] else ""
    links = f'<div class="links">{forgot}{signup}</div>'
    if accounts.access_code():  # keeps `next`, so an AI app's sign-in (/oauth/authorize) carries on after the code
        q = "?" + urlencode({"next": nxt}) if nxt and nxt != "/" else ""
        links += f'<div class="links"><a href="/access{_esc(q)}">Have an early access code?</a></div>'
    return _page("Sign in to BIZOMAT", "Welcome back. Sign in to JOGIN CAD with your email and password.", "/login",
                 [_field("email", "Email", "email", "username", not email, email),
                  _field("password", "Password", "password", "current-password", bool(email), invalid=bool(error))],
                 "Sign in", nxt, error, links, _google_block(nxt), doctitle="Sign in")


def _access_page(nxt="/", error="", code=""):
    """Early access: type the owner's code, skip sign-up, work as an Internal tester (accounts.create_tester)."""
    return _page("Early access", "Enter your access code to try JOGIN CAD. No account needed.", "/access",
                 [_field("code", "Access code", "text", "off", True, code, invalid=bool(error)).replace(
                     'autocomplete="off"', 'autocomplete="off" spellcheck="false" autocapitalize="off"')], "Start", nxt, error,
                 f'<div class="links"><a href="/login{_esc("?" + urlencode({"next": nxt}) if nxt and nxt != "/" else "")}">I have an account</a></div>')


def _access_closed_page() -> bytes:
    page = _page("Early access", "Early access is closed at the moment. Ask the person who gave you the code.", "/login", [],
                 "Sign in instead", "/")
    return page.replace(b'method="post" action="/login"', b'method="get" action="/login"').replace(b'<input type="hidden" name="next" value="/">', b"")


# A new account's password: the form fills in a strong one (shown as dots, with Show), the person keeps it or types
# their own. A kept one is shown to them once more after sign-in (hold_new_password), as only its hash is stored.
_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
SHOW_SCRIPT = ("<script>document.querySelectorAll('.pw-show').forEach(function(b){b.addEventListener('click',function(){"
               "var i=document.getElementById(b.getAttribute('aria-controls'));var s=i.type==='password';i.type=s?'text':'password';"
               "b.textContent=s?'Hide':'Show';b.setAttribute('aria-pressed',String(s));});});</script>")


def suggest_password() -> str:
    raw = "".join(secrets.choice(_ALPHABET) for _ in range(16))
    return "-".join(raw[i:i + 4] for i in range(0, 16, 4))


def _new_password_field() -> str:
    pw = suggest_password()
    return ('<label for="new_password">Password</label><div class="pw-row">'
            f'<input id="new_password" name="new_password" type="password" autocomplete="new-password" value="{pw}" minlength="8"'
            ' required spellcheck="false" aria-describedby="new_password-note">'
            '<button class="pw-show" type="button" aria-controls="new_password" aria-pressed="false">Show</button></div>'
            f'<input type="hidden" name="suggested" value="{pw}">'
            '<div class="note" id="new_password-note">We filled in a strong password for you. Keep it, or type your own '
            '(at least 8 characters). If you keep it, it is shown to you once after you sign in.</div>')


def _password_by(form: dict) -> str:
    """"suggested" when the person kept the password the form filled in, else "self"."""
    given, offered = form.get("new_password", ""), form.get("suggested", "")
    return "suggested" if given and offered and hmac.compare_digest(given.encode(), offered.encode()) else "self"


_NEW_PASSWORDS: dict[str, tuple[str, float]] = {}  # session hash -> (kept suggested password, until); memory only
NEW_PASSWORD_MINUTES = 30


def hold_new_password(session: str, pw: str) -> None:
    import time
    from . import accounts
    now = time.time()
    for k in [k for k, (_, until) in _NEW_PASSWORDS.items() if until < now]:
        del _NEW_PASSWORDS[k]
    if len(_NEW_PASSWORDS) < 1000:
        _NEW_PASSWORDS[accounts._sha(session)] = (pw, now + NEW_PASSWORD_MINUTES * 60)


def new_password_for(scope, drop: bool = False) -> str | None:
    """The suggested password this browser's new account kept, for the one-time notice after sign-in."""
    import time
    from . import accounts
    tok = _cookie(scope, ACCOUNT_COOKIE)
    if not tok:
        return None
    k = accounts._sha(tok)
    pw, until = _NEW_PASSWORDS.get(k, (None, 0))
    if drop or until < time.time():
        _NEW_PASSWORDS.pop(k, None)
        return None
    return pw


def _signup_page(nxt="/", error="", form=None):
    form = form or {}
    return _page("Create an account", "Create your account for JOGIN CAD.", "/signup",
                 [_field("name", "Your name", "text", "name", True, form.get("name", "")),
                  _field("email", "Email", "email", "username", False, form.get("email", "")),
                  _new_password_field()],
                 "Create account", nxt, error, '<div class="links"><a href="/login">I already have an account</a></div>' + SHOW_SCRIPT,
                 _google_block(nxt, verb="Sign up"))


def _setup_page(nxt, error="", form=None):
    form = form or {}
    f = [_field("name", "Your name", "text", "name", True, form.get("name", "")),
         _field("email", "Email", "email", "username", False, form.get("email", "")),
         _new_password_field()]
    on = form.get("open_signup", "on" if not form else "") == "on"
    f.append('<label class="check"><input type="checkbox" name="open_signup" value="on"' + (" checked" if on else "")
             + '> Anyone can create their own account. You can change this on the Admin page.</label>')
    return _page("Set up JOGIN CAD", "Create the administrator account. This page shows only once: after this, everyone signs in with their email and password.", "/setup", f,
                 "Create account", nxt, error,
                 '<div class="note center">Not the administrator? JOGIN CAD is not set up here yet. Ask the person who runs it, '
                 'then come back to create your account.</div>' + SHOW_SCRIPT)


def _join_page(token, error="", form=None):
    form = form or {}
    return _page("Join JOGIN CAD", "You were invited to JOGIN CAD. Create your account.",
                 f"/join/{quote(token)}", [_field("name", "Your name", "text", "name", True, form.get("name", "")),
                                           _field("email", "Email", "email", "username", False, form.get("email", "")),
                                           _new_password_field()],
                 "Create account", "/", error, '<div class="links"><a href="/login">I already have an account</a></div>' + SHOW_SCRIPT,
                 _google_block("/", token, "Join"))


async def _send(send, status: int, body: bytes, headers: list) -> None:
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


SUSPENDED = "This account is suspended. Ask your administrator."
TOO_MANY = "Too many tries. Wait a few minutes, then try again."
TOO_MANY_NEW = "Too many new accounts from this network. Try again in an hour."
HTML = [(b"content-type", b"text/html; charset=utf-8"), (b"cache-control", b"no-store"),
        (b"x-frame-options", b"DENY"), (b"referrer-policy", b"same-origin")]


def _safe_next(n: str) -> str:
    """Only a path on this site. Browsers drop tabs and newlines from URLs, so "/\t/evil.com" would become
    "//evil.com": any control character, backslash or second slash refuses it."""
    from urllib.parse import urlsplit
    n = n or "/"
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in n) or "\\" in n or not n.startswith("/") or n.startswith("//"):
        return "/"
    parts = urlsplit(n)
    return "/" if parts.scheme or parts.netloc else n


def _secure(scope) -> str:
    return "; Secure" if _headers(scope).get("x-forwarded-proto") == "https" or scope.get("scheme") == "https" else ""


def _set_account_cookie(scope, token: str) -> bytes:
    return (f"{ACCOUNT_COOKIE}={token}; Path=/; Max-Age={90 * 86400}; HttpOnly; SameSite=Lax{_secure(scope)}").encode()


async def _new_account_cookie(scope, u: dict, form: dict) -> bytes:
    """Sign a new account in; when it kept the suggested password, hold it for the one-time notice."""
    from . import accounts
    token = await asyncio.to_thread(accounts.start_session, u["id"])
    if _password_by(form) == "suggested":
        hold_new_password(token, form["new_password"])
    return _set_account_cookie(scope, token)


def _clear(name: str) -> bytes:
    return f"{name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax".encode()


async def _form(receive) -> dict:
    body = b""
    while True:
        m = await receive()
        body += m.get("body", b"")
        if not m.get("more_body") or len(body) > 20000:
            break
    return {k: v[0] for k, v in parse_qs(body.decode(errors="ignore")).items()}


# Sign-in guesses: at most LIMIT failures per WINDOW for one email, and per IP_WINDOW from one client address
# (IPv6: one /64), then a wait. New accounts (early access, open sign-up): at most NEW_PER_HOUR per address an hour.
LIMIT = 8
WINDOW = 15 * 60
IP_WINDOW = 5 * 60
NEW_PER_HOUR = 30
_fails: dict[str, list[float]] = {}
_made: dict[str, list[float]] = {}


def _net(ip: str) -> str:
    """One client for the limits: an IPv6 address counts as its /64 (one home or one server holds a whole /64)."""
    import ipaddress
    try:
        a = ipaddress.ip_address(ip.strip().strip("[]").split("%")[0])
    except ValueError:
        return ip
    if a.version == 6 and a.ipv4_mapped:
        return str(a.ipv4_mapped)
    return str(ipaddress.ip_network(f"{a}/64", strict=False)) if a.version == 6 else str(a)


# Cloudflare's published edge addresses (https://www.cloudflare.com/ips/, checked Nov 2026). When bizomat.ai is proxied
# by Cloudflare, every request reaches Fly from one of them and the visitor's address is in CF-Connecting-IP. That
# header is believed only from these addresses: anyone else could write it.
CLOUDFLARE_NETS = ("173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
                   "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
                   "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
                   "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
                   "2a06:98c0::/29", "2c0f:f248::/32")


def _from_cloudflare(ip: str) -> bool:
    import ipaddress
    try:
        a = ipaddress.ip_address(ip.strip().strip("[]"))
    except ValueError:
        return False
    return any(a in ipaddress.ip_network(n) for n in CLOUDFLARE_NETS)


def _client(scope) -> str:
    h = _headers(scope)
    if os.environ.get("OPENSKETCH_CLIENT_IP_HEADER", "").strip().lower() == "cf-connecting-ip":
        # Cloudflare Containers: the server is reachable only through its Worker (bizomat-mcp), and Cloudflare's edge
        # sets CF-Connecting-IP on every request that reaches the Worker, so the header is the visitor's address.
        cf = (h.get("cf-connecting-ip") or "").strip()
        if cf:
            return _net(cf)
    ip = h.get("fly-client-ip") or (h.get("x-forwarded-for") or "").split(",")[0].strip()
    ip = ip or (scope.get("client") or ("?",))[0]
    cf = (h.get("cf-connecting-ip") or "").strip()
    if cf and _from_cloudflare(ip):  # the visitor behind Cloudflare's proxy, never a header from anyone else
        ip = cf
    return _net(ip)


def _window(key: str) -> float:
    return WINDOW if key.startswith("email:") else IP_WINDOW


def _prune(table: dict, window, keep: int = 5000) -> None:
    """Forget keys whose last entry is older than their window, never the whole table (clearing it let anyone reset
    a counter by filling it); past keep * 4 keys, the quietest go."""
    import time
    if len(table) <= keep:
        return
    now = time.time()
    for k in [k for k, v in table.items() if not v or now - v[-1] >= window(k)]:
        table.pop(k, None)
    if len(table) > keep * 4:
        for k in sorted(table, key=lambda k: table[k][-1])[:len(table) - keep * 2]:
            table.pop(k, None)


def _limited(*keys: str) -> bool:
    import time
    now = time.time()
    for k in keys:
        recent = [t for t in _fails.get(k, []) if now - t < _window(k)]
        if recent:
            _fails[k] = recent
        else:
            _fails.pop(k, None)
        if len(recent) >= LIMIT:
            return True
    return False


def _failed(*keys: str) -> None:
    import time
    _prune(_fails, _window)
    for k in keys:
        _fails.setdefault(k, []).append(time.time())


def _new_account_ok(scope) -> bool:
    """Counts one new account from this address; False past NEW_PER_HOUR an hour (a script with the code)."""
    import time
    now, k = time.time(), _client(scope)
    _prune(_made, lambda _k: 3600)
    hits = [t for t in _made.get(k, []) if now - t < 3600]
    if len(hits) >= NEW_PER_HOUR:
        _made[k] = hits
        return False
    _made[k] = hits + [now]
    return True


OAUTH_PUBLIC = ("/oauth/register", "/oauth/token", "/oauth/revoke")


def _machine_path(path: str) -> bool:
    """Paths AI apps call from their own servers or tools: no cookies, their own keys, so no sign-in page and no
    same-site check (consent at /oauth/authorize is not one of them)."""
    return (path in ("/mcp", "/mcp/") or path.startswith("/mcp/") or path in OAUTH_PUBLIC
            or path in ("/solidworks/mcp", "/solidworks/mcp/") or path.startswith("/solidworks/mcp/")
            or path.startswith("/.well-known/oauth-")
            or path.startswith(("/v2/device/", "/v2/devices/", "/v2/bridge/")) or path == "/v2/keys"
            # BIZOMAT ERP's server: its own signed assertion on every request (erplink.py), never a cookie
            or path.startswith("/api/erp/v1/"))


def _same_origin(scope) -> bool:
    """A browser request that changes something must come from this site's own pages (Origin /
    Sec-Fetch-Site). Requests without those headers (scripts, tests, MCP clients) are not browsers."""
    h = _headers(scope)
    site = h.get("sec-fetch-site")
    if site and site not in ("same-origin", "none"):
        return False
    origin = h.get("origin")
    if origin and origin != "null":
        from urllib.parse import urlsplit
        host = h.get("x-forwarded-host") or h.get("host") or ""
        return urlsplit(origin).netloc.lower() == host.lower()
    return origin != "null"


# The signed-in pages a visitor may arrive at from an old link or a search result, and their section in BIZOMAT ERP
# (owner, 20 Nov 2026: every page of JOGIN CAD inside the ERP). Only while the ERP says the pages open there
# (cad_redirect); ?here=1 keeps the sign-in here. Admin is the server owner's and keeps its own way in.
ERP_PAGES = {"/dashboard": "", "/assistant": "/assistants", "/solidworks": "/computers", "/tools": "/tools",
             "/history": "/history", "/settings": "/access"}


def _erp_page(path: str, scope) -> str | None:
    if path not in ERP_PAGES or b"here=1" in (scope.get("query_string") or b""):
        return None
    from . import erplink
    if not erplink.redirect_on():
        return None
    return erplink.erp_url("/erp/cad" + ERP_PAGES[path])


class PasswordGate:
    """ASGI middleware: sign-in pages, the session check, sign-out. MCP paths (and the add-in's link) are
    checked by their own tokens instead. Puts the signed-in person in scope["state"]["user"]."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        if any(seg in (".", "..") for seg in path.split("/")) or "//" in path or "\\" in path:
            # "/mcp/../x" would count as a machine path here and then reach a file: never pass such a path on
            return await _send(send, 400, b'{"error":"Bad path."}', [(b"content-type", b"application/json")])
        if scope.get("method") not in ("GET", "HEAD", "OPTIONS") and not _machine_path(path) and not _same_origin(scope):
            return await _send(send, 403, b'{"error":"This request did not come from a JOGIN CAD page."}', [(b"content-type", b"application/json")])
        if path == "/healthz" and scope.get("method") in ("GET", "HEAD"):  # the supervisor's check: no data, no sign-in
            return await self.app(scope, receive, send)
        if path == "/privacy" and scope.get("method") in ("GET", "HEAD"):
            return await _send(send, 200, privacy_page(_signed_in_quietly(scope), public_url(_headers(scope))),
                               [(b"content-type", b"text/html; charset=utf-8"), (b"cache-control", b"no-cache")])
        from . import accounts
        try:
            m = mode(scope)
        except accounts.AccountError as e:  # damaged or missing accounts file: closed, never open
            return await _send(send, 503, json.dumps({"error": str(e)}).encode(), [(b"content-type", b"application/json")])
        if path in ("/login", "/setup", "/reset", "/logout", "/signup", "/access") or path.startswith("/join/") or path.startswith(("/auth/google", "/auth/bizomat")):
            return await self._page(path, scope, receive, send)
        # /mcp and /mcp/<key> (and the add-in's /mcp/sw/): their tokens are the keys. OAuth metadata, registration,
        # token and revoke are for AI apps (no cookies).
        if _machine_path(path):
            return await self.app(scope, receive, send)
        # The favicon and fonts hold no data.
        if scope.get("method") in ("GET", "HEAD") and (path in PUBLIC_FILES or path.startswith(PUBLIC_DIRS)):
            return await self.app(scope, receive, send)
        if m == "setup":  # nobody owns this server yet: the product pages and the setup page only
            scope.setdefault("state", {})["user"] = None
            if scope.get("method") in ("GET", "HEAD") and (path == "/" or path in PUBLIC_PAGES):
                return await self.app(scope, receive, send)
            if scope.get("method") == "GET" and not path.startswith("/api/"):
                return await _send(send, 303, b"", [(b"location", b"/setup")])
            return await _send(send, 401, b'{"error":"JOGIN CAD is not set up yet."}', [(b"content-type", b"application/json")])
        user = current_user(scope, m)
        scope.setdefault("state", {})["user"] = user
        if m == "open" or user is not None:
            return await self.app(scope, receive, send)
        # The product page (/ for visitors) and the documentation are public: they hold no data.
        if scope.get("method") in ("GET", "HEAD") and (path == "/" or path in PUBLIC_PAGES):
            return await self.app(scope, receive, send)
        if scope.get("method") == "GET" and not path.startswith("/api/"):
            moved = _erp_page(path, scope)
            if moved:  # an old link or a search result: straight to the same section in BIZOMAT ERP, which signs in
                return await _send(send, 302, b"", [(b"location", moved.encode()), (b"cache-control", b"no-store")])
            nxt = path + ("?" + scope["query_string"].decode() if scope.get("query_string") else "")
            return await _send(send, 303, b"", [(b"location", f"/login?next={quote(nxt)}".encode())])
        return await _send(send, 401, b'{"error":"Sign in to JOGIN CAD first."}', [(b"content-type", b"application/json")])

    async def _google(self, path, scope, q, go, send):
        return await _google_flow(path, scope, q, go, send)

    async def _page(self, path, scope, receive, send):
        from . import accounts
        q = {k: v[0] for k, v in parse_qs(scope.get("query_string", b"").decode()).items()}
        post = scope.get("method") == "POST"
        form = await _form(receive) if post else {}
        nxt = _safe_next(form.get("next") or q.get("next") or "/")
        m = mode(scope)

        def go(location: str, *cookies: bytes):
            return _send(send, 303, b"", [(b"location", location.encode())] + [(b"set-cookie", c) for c in cookies])

        if path == "/logout":
            tok = _cookie(scope, ACCOUNT_COOKIE)
            if tok:
                await asyncio.to_thread(accounts.end_session, tok)
            return await go("/login" if m != "open" else "/", _clear(ACCOUNT_COOKIE), _clear(COOKIE))

        if m == "setup" and path != "/setup":  # sign-up, invites, early access and sign-in wait for the owner
            return await go("/setup")

        if path == "/auth/google" or path == "/auth/google/callback":
            return await self._google(path, scope, q, go, send)

        if path == "/auth/bizomat" or path == "/auth/bizomat/callback":
            return await _bizomat_flow(path, scope, q, go, send)

        if path == "/access":
            if m != "accounts":
                return await go("/")
            if not accounts.access_code() or _password_retired():  # retired: every account is a BIZOMAT one
                return await _send(send, 410, _access_closed_page(), HTML)
            if not post:
                if current_user(scope) is not None:
                    return await go(nxt)  # already signed in on this browser
                return await _send(send, 200, _access_page(nxt, code=(q.get("code") or "")[:40]), HTML)
            ip = "ip:" + _client(scope)
            if _limited(ip):
                return await _send(send, 429, _access_page(nxt, TOO_MANY), HTML)
            if not accounts.check_access(form.get("code", "")):
                _failed(ip)
                await asyncio.sleep(1)  # slow down guessing
                return await _send(send, 401, _access_page(nxt, "That code is not right. Check it and try again.",
                                                           form.get("code", "")[:40]), HTML)
            if not _new_account_ok(scope):
                return await _send(send, 429, _access_page(nxt, TOO_MANY_NEW), HTML)
            try:
                u = await asyncio.to_thread(accounts.create_tester)
            except accounts.AccountError as e:
                return await _send(send, 503, _access_page(nxt, str(e)), HTML)
            return await go(nxt, _set_account_cookie(scope, await asyncio.to_thread(accounts.start_session, u["id"])))

        if path == "/signup":
            if m != "accounts" or not accounts.settings()["open_signup"]:
                return await go("/login")
            if _password_retired():  # new accounts come from BIZOMAT's (accounts.bizomat_user), as everyone signs in
                return await go("/auth/bizomat?" + urlencode({"next": nxt}))
            if not post:
                return await _send(send, 200, _signup_page(nxt), HTML)
            if not _new_account_ok(scope):
                return await _send(send, 429, _signup_page(nxt, TOO_MANY_NEW, form), HTML)
            try:
                u = await asyncio.to_thread(accounts.sign_up, form.get("email", ""), form.get("name", ""), form.get("new_password", ""),
                                            by=_password_by(form))
            except accounts.AccountError as e:
                return await _send(send, 400, _signup_page(nxt, str(e), form), HTML)
            return await go(nxt, await _new_account_cookie(scope, u, form))

        if path.startswith("/join/"):
            token = path[len("/join/"):]
            if _password_retired():  # the invite is taken with the BIZOMAT account instead of a new password
                return await go("/auth/bizomat?" + urlencode({"next": nxt, "invite": token[:200]}))
            if not post:
                if not accounts.invite_valid(token):
                    return await _send(send, 410, _join_page(token, "This invite link has expired or was already used. Ask for a new one."), HTML)
                return await _send(send, 200, _join_page(token), HTML)
            try:
                u = await asyncio.to_thread(accounts.accept_invite, token, form.get("email", ""), form.get("name", ""), form.get("new_password", ""),
                                            by=_password_by(form))
            except accounts.AccountError as e:
                return await _send(send, 400, _join_page(token, str(e), form), HTML)
            return await go("/", await _new_account_cookie(scope, u, form))

        if path == "/setup":
            if m == "accounts":
                return await go("/login")
            if not reachable_by_others() and not is_local(scope):
                # a server set up for its own machine only (no public address) is set up from that machine, never
                # from elsewhere, nor by a page of another site open in its browser
                return await _send(send, 403, notice_page("Set up JOGIN CAD on its own computer",
                                                          "Open JOGIN CAD on the computer it runs on to create the administrator account."), HTML)
            if not post:
                return await _send(send, 200, _setup_page(nxt), HTML)
            try:  # once only: create_owner refuses as soon as any account exists (under the accounts lock)
                u = await asyncio.to_thread(accounts.create_owner, form.get("email", ""), form.get("name", ""), form.get("new_password", ""),
                                            by=_password_by(form))
            except accounts.AccountError as e:
                return await _send(send, 400, _setup_page(nxt, str(e), form), HTML)
            if form.get("open_signup") == "on":
                await asyncio.to_thread(accounts.set_open_signup, True)
            return await go(nxt, await _new_account_cookie(scope, u, form), _clear(COOKIE))

        if path == "/reset":  # the old reset with the server password: the owner resets passwords on Admin now
            return await go("/login")

        # /login
        if m == "open":
            return await go("/setup" if not post else "/")
        if not post:
            if current_user(scope, m) is not None:
                return await go(nxt)  # already signed in on this browser: straight back to work
            from . import bizomat_id, erplink
            if bizomat_id.enabled() and (_password_retired() or (erplink.redirect_on() and q.get("password") != "1")):
                # JOGIN CAD works inside BIZOMAT ERP: one sign-in, BIZOMAT's (/login?password=1 keeps this page
                # until password sign-in is retired)
                return await go("/auth/bizomat?next=" + quote(nxt))
            return await _send(send, 200, _login_page(nxt), HTML)
        if _password_retired():
            return await _send(send, 403, _retired_page(nxt), HTML)
        keys = ("ip:" + _client(scope), "email:" + form.get("email", "").strip().lower())
        if _limited(*keys):
            return await _send(send, 429, _login_page(nxt, TOO_MANY, form.get("email", "")), HTML)
        # scrypt takes ~0.1 s: off the event loop, so a sign-in never stalls everyone else
        u = await asyncio.to_thread(accounts.verify, form.get("email", ""), form.get("password", ""))
        if u is None:
            _failed(*keys)
            await asyncio.sleep(1)  # slow down guessing
            return await _send(send, 401, _login_page(nxt, "The email or password is wrong.", form.get("email", "")), HTML)
        if u.get("suspended"):  # told only after the right password
            return await _send(send, 403, _login_page(nxt, SUSPENDED, form.get("email", "")), HTML)
        return await go(nxt, _set_account_cookie(scope, await asyncio.to_thread(accounts.start_session, u["id"])))


PASSWORD_RETIRED = ("Password sign-in to JOGIN CAD is retired: everyone signs in with their BIZOMAT account, "
                    "as in BIZOMAT ERP.")


def _retired_page(nxt: str) -> bytes:
    """Password sign-in is retired: one button on to Sign in with BIZOMAT, keeping where the person was going."""
    page = _page("Sign in with BIZOMAT", PASSWORD_RETIRED, "/auth/bizomat", [], "Continue with BIZOMAT", nxt)
    return page.replace(b'method="post" action="/auth/bizomat"', b'method="get" action="/auth/bizomat"')


def _password_retired() -> bool:
    """BIZOMAT ERP's flag cad_password_retired, which acts only once every account here is linked to a BIZOMAT account
    (erplink.password_retired). Sign-in, sign-up, invites and early access then go through BIZOMAT's sign-in."""
    from . import bizomat_id, erplink
    return bizomat_id.enabled() and erplink.password_retired()


def _request_base(scope) -> str:
    """This request's own address (scheme, host and the path prefix it came in under, as https://bizomat.ai/cad), so
    the Google redirect comes back to the same site whose cookies the browser holds (fly.dev or a custom domain)."""
    h = _headers(scope)
    host = h.get("x-forwarded-host") or h.get("host") or "127.0.0.1:8000"
    proto = h.get("x-forwarded-proto") or scope.get("scheme") or "http"
    return f"{proto}://{host}{scope.get('root_path') or ''}"


async def _google_flow(path, scope, q, go, send):
    from . import accounts, oauth
    if not oauth.enabled():
        return await go("/login")
    if path == "/auth/google":
        nxt = _safe_next(q.get("next") or "/")
        me = current_user(scope) if q.get("keep") else None
        keep = me["id"] if me and me.get("tester") else ""
        url, cookie = oauth.start(_request_base(scope) + "/auth/google/callback", nxt, q.get("invite", "")[:200], keep)
        c = f"{oauth.STATE_COOKIE}={cookie}; Path=/auth/google; Max-Age={oauth.STATE_TTL}; HttpOnly; SameSite=Lax{_secure(scope)}"
        return await go(url, c.encode())
    clear = f"{oauth.STATE_COOKIE}=; Path=/auth/google; Max-Age=0; HttpOnly; SameSite=Lax".encode()
    st = oauth.read_state(_cookie(scope, oauth.STATE_COOKIE))

    async def fail(msg, status=400):
        return await _send(send, status, _login_page((st or {}).get("n", "/"), msg) if mode(scope) == "accounts" else
                           _setup_page("/", msg), HTML + [(b"set-cookie", clear)])

    if q.get("error"):
        return await fail("Google sign-in was cancelled.")
    if not st or not q.get("state") or not _eq(q["state"], st.get("s", "")):
        return await fail("The Google sign-in expired. Try again.")
    try:
        info = await oauth.exchange(q.get("code", ""), st["r"])
    except ValueError as e:
        return await fail(str(e))
    except Exception:
        return await fail("Could not reach Google. Try again.")
    if not accounts.any_users():
        return await fail("Create the owner account first, then sign in with Google.")
    verified = info.get("email_verified") in (True, "true")
    if st.get("k"):  # an early-access tester keeps their account with this Google account (accounts.keep_tester)
        me = current_user(scope)
        back = _safe_next(st.get("n") or "/")
        if not me or me["id"] != st["k"]:
            return await _send(send, 403, notice_page("Could not keep your account", "Open JOGIN CAD in the browser you "
                                                      "used with the access code, then try again.", "This browser is signed in "
                                                      "to a different account.", href=back), HTML + [(b"set-cookie", clear)])
        try:
            if not verified:
                raise accounts.AccountError("Your Google email is not verified.")
            await asyncio.to_thread(accounts.keep_tester, me["id"], info["email"], info.get("name") or "", None, info["sub"])
        except accounts.AccountError as e:
            return await _send(send, 409, notice_page("Could not keep your account", "You are still signed in, in this "
                                                      "browser.", str(e), "Back to JOGIN CAD", back), HTML + [(b"set-cookie", clear)])
        return await go(back, clear)
    domain = (info.get("email") or "").rsplit("@", 1)[-1].lower()
    managed = domain in ("gmail.com", "googlemail.com") or (info.get("hd") or "").lower() == domain
    try:
        u = await asyncio.to_thread(accounts.google_user, info["sub"], info["email"], verified, managed)
    except accounts.AccountError as e:
        return await fail(str(e), 403)
    if u is None:
        if not verified:
            return await fail("Your Google email is not verified.")
        try:
            if st.get("i") and accounts.invite_valid(st["i"]):
                u = await asyncio.to_thread(accounts.accept_invite, st["i"], info["email"], info.get("name") or "", None, google=info["sub"])
            else:
                u = await asyncio.to_thread(accounts.sign_up, info["email"], info.get("name") or "", None, google=info["sub"])
        except accounts.AccountError as e:
            msg = str(e)
            if "invite-only" in msg:
                msg = f"There is no account for {info['email']}. This server is invite-only: ask the owner for an invite link."
            return await fail(msg, 403)
    if u.get("suspended"):
        return await fail(SUSPENDED, 403)
    return await go(_safe_next(st.get("n") or "/"), _set_account_cookie(scope, await asyncio.to_thread(accounts.start_session, u["id"])), clear)


async def _bizomat_flow(path, scope, q, go, send):
    """Sign in with BIZOMAT (bizomat_id.py): the same account rules as Google, without the early-access keep step."""
    from . import accounts, bizomat_id, oauth
    if not bizomat_id.enabled():
        return await go("/login")
    if path == "/auth/bizomat":
        nxt = _safe_next(q.get("next") or "/")
        url, cookie = bizomat_id.start(_request_base(scope) + "/auth/bizomat/callback", nxt, q.get("invite", "")[:200])
        c = f"{bizomat_id.STATE_COOKIE}={cookie}; Path=/auth/bizomat; Max-Age={bizomat_id.STATE_TTL}; HttpOnly; SameSite=Lax{_secure(scope)}"
        return await go(url, c.encode())
    clear = f"{bizomat_id.STATE_COOKIE}=; Path=/auth/bizomat; Max-Age=0; HttpOnly; SameSite=Lax".encode()
    st = oauth.read_state(_cookie(scope, bizomat_id.STATE_COOKIE))

    async def fail(msg, status=400):
        return await _send(send, status, _login_page((st or {}).get("n", "/"), msg) if mode(scope) == "accounts" else
                           _setup_page("/", msg), HTML + [(b"set-cookie", clear)])

    if not st or not q.get("state") or not _eq(q["state"], st.get("s", "")):
        return await fail("The BIZOMAT sign-in expired. Try again.")
    if q.get("error"):
        return await fail("BIZOMAT sign-in was cancelled.")
    try:
        info = await bizomat_id.exchange(q.get("code", ""), st["r"], st["s"])
    except ValueError as e:
        return await fail(str(e))
    except Exception:
        return await fail("Could not reach BIZOMAT. Try again.")
    if not accounts.any_users():
        return await fail("Create the owner account first, then sign in with BIZOMAT.")
    verified = info.get("email_verified") is True
    try:
        u = await asyncio.to_thread(accounts.bizomat_user, info["sub"], info["email"], verified)
    except accounts.AccountError as e:
        return await fail(str(e), 403)
    if u is None:
        if not verified:
            return await fail("Your BIZOMAT email is not confirmed yet. Confirm it from the email BIZOMAT sent you, then try again.")
        try:
            if st.get("i") and accounts.invite_valid(st["i"]):
                u = await asyncio.to_thread(accounts.accept_invite, st["i"], info["email"], info.get("name") or "", None,
                                            bizomat=info["sub"])
            else:
                u = await asyncio.to_thread(accounts.sign_up, info["email"], info.get("name") or "", None, bizomat=info["sub"])
        except accounts.AccountError as e:
            msg = str(e)
            if "invite-only" in msg:
                msg = f"There is no account for {info['email']}. This server is invite-only: ask the owner for an invite link."
            return await fail(msg, 403)
    if u.get("suspended"):
        return await fail(SUSPENDED, 403)
    return await go(_safe_next(st.get("n") or "/"), _set_account_cookie(scope, await asyncio.to_thread(accounts.start_session, u["id"])), clear)


def _esc(t: str) -> str:
    return str(t).replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;")
