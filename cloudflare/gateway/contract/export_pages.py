"""The Python server's page templates that the TypeScript gateway fills in (Option B, 28 Nov 2026).

Writes contract/pages.json: the sign-in page template (auth.page_template(): a str.format template with {doctitle},
{title}, {sub}, {action}, {fields}, {button}, {next}, {top}, {pitch}, {error}, {links}), the privacy page signed in
and out, the page Content-Security-Policy and the small fragments the forms use; and (B5) every page of the signed-in
app for the owner and for a member, the product page, the docs and the 404 page, signed in and out. Each is rendered with the public
address BASE_MARK, which the gateway replaces with its own. tests/test_gateway_contract.py keeps the file current.

    python cloudflare/gateway/contract/export_pages.py [--check]
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

OUT = Path(__file__).with_name("pages.json")
BASE_MARK = "https://kevos-gateway-base.invalid"
# the docs page shows the server's own address only when it is https (site.docs: else https://kevos.com), so it is also
# rendered for a plain http address (a local test)
HTTP_MARK = "http://kevos-gateway-base.invalid"


def _mask(html: str) -> str:
    import re
    return re.sub(r'value="[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}"', 'value="PW-MASK"', html)


def export() -> dict:
    os.environ["OPENSKETCH_DATA"] = tempfile.mkdtemp(prefix="kevos-pages-")
    os.environ["OPENSKETCH_PUBLIC_URL"] = BASE_MARK
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from opensketch import app_pages, auth, server, site
    return {
        # B5: the signed-in app (each section, for the owner and for a member), the public pages and the 404 page
        "app": {name: {"owner": fn(BASE_MARK, True).decode(), "member": fn(BASE_MARK, False).decode()}
                for name, fn in app_pages.PAGES.items() if name != "admin"},
        "admin": app_pages.admin(BASE_MARK, True).decode(),
        "site": {page: {"signed_in": fn(True, BASE_MARK).decode(), "signed_out": fn(False, BASE_MARK).decode()}
                 for page, fn in (("landing", site.landing), ("docs", site.docs), ("not_found", site.not_found))},
        "http_mark": HTTP_MARK,
        "docs_http": {"signed_in": site.docs(True, HTTP_MARK).decode(), "signed_out": site.docs(False, HTTP_MARK).decode()},
        "page_headers": server.PAGE_HEADERS,
        "public_headers": server.PUBLIC_HEADERS,
        "base_mark": BASE_MARK,
        "auth_template": auth.page_template(),
        "privacy": {"signed_out": auth.privacy_page(False, BASE_MARK).decode(), "signed_in": auth.privacy_page(True, BASE_MARK).decode()},
        "csp": server.PAGE_CSP,
        "show_script": auth.SHOW_SCRIPT,
        "google_g": auth.GOOGLE_G,
        "pitch": auth.PITCH,
        # whole pages to compare with the gateway's (the suggested password is random: masked as PW-MASK)
        "rendered": {
            "login": auth._login_page("/").decode(),
            "login_error": auth._login_page("/oauth/authorize?client_id=x", "The email or password is wrong.", "a@example.test").decode(),
            "access": auth._access_page("/", "That code is not right. Check it and try again.", "abc").decode(),
            "access_closed": auth._access_closed_page().decode(),
            "notice": auth.notice_page("Set up KEVOS CAD on its own computer", "Open KEVOS CAD on the computer it runs on.").decode(),
            "oauth_problem": auth.oauth_problem_page("The app sent a return address it did not register.").decode(),
            "consent": auth.consent_page("Claude", "https://claude.ai/api/mcp/auth_callback", {"name": "Ann <A>", "email": "ann@example.test"},
                                         "blob.sig").decode(),
            "consent_local": auth.consent_page("Inspector", "http://localhost:6274/cb", None, "b", "apps.example.test").decode(),
            "setup": _mask(auth._setup_page("/").decode()),
            "join": _mask(auth._join_page("tok en", "This invite link has expired or was already used. Ask for a new one.").decode()),
        },
    }


def main() -> None:
    text = json.dumps(export(), indent=1, ensure_ascii=False) + "\n"
    if "--check" in sys.argv:
        same = OUT.exists() and OUT.read_text(encoding="utf-8") == text
        print("pages up to date" if same else "pages out of date: run export_pages.py")
        sys.exit(0 if same else 1)
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT} ({len(text)} bytes)")


if __name__ == "__main__":
    main()
