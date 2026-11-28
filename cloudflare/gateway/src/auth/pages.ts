// The sign-in, consent and notice pages: auth.py's pages filled into the Python server's own template
// (contract/pages.json), so they look and read exactly the same.

import { randomInt } from 'node:crypto';
import pages from '../../contract/pages.json';
import type { PublicUser } from './accounts';

const P = pages as unknown as {
  base_mark: string; auth_template: string; privacy: { signed_out: string; signed_in: string }; csp: string;
  show_script: string; google_g: string; pitch: string;
};

export const PAGE_CSP = P.csp;
export const SHOW_SCRIPT = P.show_script;
export const HTML_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin', 'content-security-policy': P.csp, 'x-content-type-options': 'nosniff',
};

export function esc(t: unknown): string {
  return String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Python's str.format for this template: {name} fields, {{ and }} for braces. */
function format(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{|\}\}|\{([a-z_]+)\}/g, (m, name) => (m === '{{' ? '{' : m === '}}' ? '}' : values[name] ?? ''));
}

const withBase = (html: string, base: string) => html.split(P.base_mark).join(base);

export class Pages {
  constructor(private readonly base: string, private readonly googleOn: () => boolean = () => false) {}

  html(body: string, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(body, { status, headers: { ...HTML_HEADERS, ...extra } });
  }

  privacy(signedIn: boolean): string {
    return withBase(signedIn ? P.privacy.signed_in : P.privacy.signed_out, this.base);
  }

  field(name: string, label: string, kind = 'text', auto = '', focus = false, value = '', note = '', invalid = false): string {
    const described = [note ? `${name}-note` : '', invalid ? 'err' : ''].filter(Boolean).join(' ');
    return `<label for="${name}">${label}</label><input id="${name}" name="${name}" type="${kind}" autocomplete="${auto}"`
      + ` value="${esc(value)}"${focus ? ' autofocus' : ''} required`
      + (described ? ` aria-describedby="${described}"` : '') + (invalid ? ' aria-invalid="true"' : '') + '>'
      + (note ? `<div class="note" id="${name}-note">${note}</div>` : '');
  }

  page(title: string, sub: string, action: string, fields: string[], button: string, nxt = '/', error = '', links = '', top = '',
       pitch = P.pitch, doctitle = ''): string {
    return withBase(format(P.auth_template, {
      doctitle: doctitle || title, title, sub, action, fields: fields.join(''), button, next: esc(nxt), top, pitch,
      error: error ? `<div class="err" id="err" role="alert">${esc(error)}</div>` : '', links,
    }), this.base);
  }

  googleBlock(nxt = '/', invite = '', verb = 'Continue'): string {
    if (!this.googleOn()) return '';
    const q = new URLSearchParams(Object.entries({ next: nxt, invite }).filter(([, v]) => v && v !== '/') as [string, string][]).toString();
    return `<a class="gbtn" href="/auth/google${q ? '?' + q : ''}">${P.google_g}<span>${verb} with Google</span></a><div class="or">or with email</div>`;
  }

  login(nxt: string, error = '', email = '', opts: { openSignup: boolean; accessCode: boolean }): string {
    let links = '<div class="links"><span class="note">Forgot your password? Ask your administrator.</span>'
      + (opts.openSignup ? '<a href="/signup">Create an account</a>' : '') + '</div>';
    if (opts.accessCode) {
      const q = nxt && nxt !== '/' ? '?' + new URLSearchParams({ next: nxt }) : '';
      links += `<div class="links"><a href="/access${esc(q)}">Have an early access code?</a></div>`;
    }
    return this.page('Sign in to KEVOS CAD', 'Welcome back. Sign in to KEVOS CAD with your email and password.', '/login',
      [this.field('email', 'Email', 'email', 'username', !email, email),
       this.field('password', 'Password', 'password', 'current-password', !!email, '', '', !!error)],
      'Sign in', nxt, error, links, this.googleBlock(nxt), P.pitch, 'Sign in');
  }

  access(nxt = '/', error = '', code = ''): string {
    const q = nxt && nxt !== '/' ? '?' + new URLSearchParams({ next: nxt }) : '';
    return this.page('Early access', 'Enter your access code to try KEVOS CAD. No account needed.', '/access',
      [this.field('code', 'Access code', 'text', 'off', true, code, '', !!error).replace('autocomplete="off"', 'autocomplete="off" spellcheck="false" autocapitalize="off"')],
      'Start', nxt, error, `<div class="links"><a href="/login${esc(q)}">I have an account</a></div>`);
  }

  accessClosed(): string {
    return this.page('Early access', 'Early access is closed at the moment. Ask the person who gave you the code.', '/login', [], 'Sign in instead', '/')
      .replace('method="post" action="/login"', 'method="get" action="/login"').replace('<input type="hidden" name="next" value="/">', '');
  }

  newPasswordField(): string {
    const pw = suggestPassword();
    return '<label for="new_password">Password</label><div class="pw-row">'
      + `<input id="new_password" name="new_password" type="password" autocomplete="new-password" value="${pw}" minlength="8"`
      + ' required spellcheck="false" aria-describedby="new_password-note">'
      + '<button class="pw-show" type="button" aria-controls="new_password" aria-pressed="false">Show</button></div>'
      + `<input type="hidden" name="suggested" value="${pw}">`
      + '<div class="note" id="new_password-note">We filled in a strong password for you. Keep it, or type your own '
      + '(at least 8 characters). If you keep it, it is shown to you once after you sign in.</div>';
  }

  signup(nxt = '/', error = '', form: Record<string, string> = {}): string {
    return this.page('Create an account', 'Create your account for KEVOS CAD.', '/signup',
      [this.field('name', 'Your name', 'text', 'name', true, form.name ?? ''), this.field('email', 'Email', 'email', 'username', false, form.email ?? ''),
       this.newPasswordField()],
      'Create account', nxt, error, '<div class="links"><a href="/login">I already have an account</a></div>' + SHOW_SCRIPT,
      this.googleBlock(nxt, '', 'Sign up'));
  }

  setup(nxt: string, error = '', form: Record<string, string> = {}): string {
    const f = [this.field('name', 'Your name', 'text', 'name', true, form.name ?? ''), this.field('email', 'Email', 'email', 'username', false, form.email ?? ''),
      this.newPasswordField()];
    const on = (form.open_signup ?? (Object.keys(form).length ? '' : 'on')) === 'on';
    f.push('<label class="check"><input type="checkbox" name="open_signup" value="on"' + (on ? ' checked' : '')
      + '> Anyone can create their own account. You can change this on the Admin page.</label>');
    return this.page('Set up KEVOS CAD', 'Create the administrator account. This page shows only once: after this, everyone signs in with their email and password.', '/setup', f,
      'Create account', nxt, error,
      '<div class="note center">Not the administrator? KEVOS CAD is not set up here yet. Ask the person who runs it, '
      + 'then come back to create your account.</div>' + SHOW_SCRIPT);
  }

  join(token: string, error = '', form: Record<string, string> = {}): string {
    return this.page('Join KEVOS CAD', 'You were invited to KEVOS CAD. Create your account.', `/join/${encodeURIComponent(token)}`,
      [this.field('name', 'Your name', 'text', 'name', true, form.name ?? ''), this.field('email', 'Email', 'email', 'username', false, form.email ?? ''),
       this.newPasswordField()],
      'Create account', '/', error, '<div class="links"><a href="/login">I already have an account</a></div>' + SHOW_SCRIPT,
      this.googleBlock('/', token, 'Join'));
  }

  consent(appName: string, redirectUri: string, user: PublicUser | null, req: string, appHost = ''): string {
    let host = '', local = true;
    try {
      const u = new URL(redirectUri);
      const hn = u.hostname.replace(/^\[|\]$/g, '');
      host = hn || u.protocol + '//';
      local = ['localhost', '127.0.0.1', '::1'].includes(hn) || !['http:', 'https:'].includes(u.protocol);
    } catch { /* keep the defaults */ }
    const name = esc(appName);
    const who = user ? `<b>${esc(user.name || '')}</b> (${esc(user.email || '')})` : '<b>this server</b>';
    const can = ['Work in SOLIDWORKS on your computers through KEVOS CAD', 'Create and change parts, assemblies and drawings',
      'Import, measure, preview and export your models'];
    const top = `<ul class="can">${can.map((c) => `<li>${c}</li>`).join('')}</ul>`
      + `<div class="note">Signed in as ${who}. Not you? <a href="/logout">Sign out</a></div>`
      + `<div class="note">You return to <b>${esc(host)}</b> after this.`
      + (local ? ' That is an app on this computer: allow it only if you just started connecting it.' : '') + '</div>';
    const links = '<button type="submit" name="action" value="deny" class="ghost">Cancel</button>'
      + '<div class="note center">You can disconnect it at any time on your KEVOS CAD dashboard.</div>';
    const sub = `${name} wants to use KEVOS CAD to work in SOLIDWORKS for you.` + (appHost ? ` Its details come from <b>${esc(appHost)}</b>.` : '');
    return this.page(`Connect ${name}`, sub, '/oauth/authorize', [`<input type="hidden" name="req" value="${esc(req)}">`], 'Allow', '/', '', links, top);
  }

  notice(title: string, sub: string, message = '', button = 'Go to KEVOS CAD', href = '/'): string {
    return this.page(title, sub, '/', [], button, '/', message)
      .replace('method="post" action="/"', `method="get" action="${esc(href)}"`).replace('<input type="hidden" name="next" value="/">', '');
  }

  oauthProblem(message: string): string {
    return this.page('Could not connect', 'Your AI assistant sent a sign-in request that KEVOS CAD cannot accept.', '/', [], 'Go to KEVOS CAD', '/', message)
      .replace('method="post" action="/"', 'method="get" action="/"').replace('<input type="hidden" name="next" value="/">', '');
  }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** auth.suggest_password: 16 characters in four groups. */
export function suggestPassword(): string {
  const raw = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return [0, 4, 8, 12].map((i) => raw.slice(i, i + 4)).join('-');
}
