# Security Policy

## Reporting a vulnerability

Please report security issues privately through the repository's **Security Advisories**
("Report a vulnerability") rather than opening a public issue. Include reproduction
steps, the affected version/commit and any relevant configuration.

## Security model

SiteDeck is designed for **one trusted administrator** who hosts a single site.

- **Admin authentication**: password hashed with scrypt; session tokens are random
  256-bit values stored server-side; cookies are `HttpOnly` + `SameSite=Lax` and
  marked `Secure` behind HTTPS. Login and private-site unlock are rate limited.
- **CSRF / origin checks**: state-changing API requests validate the `Origin` header
  against the request host when present.
- **Uploads**: file names are normalised, extensions whitelisted, path traversal is
  rejected, and per-file / total size limits are enforced.
- **PHP sandbox**: hosted PHP runs as an unprivileged user (`pc-php`, falling back to
  `www-data`), with `open_basedir` limited to the site's own version, current and
  runtime directories, read-only site code, a private writable runtime directory,
  command execution / process control functions disabled, FFI disabled, and
  `allow_url_include=0`. Network access is configurable (allowed by default in the
  current release; disable it in *Firewall → PHP security* if not needed).
- **Known limitation**: `eval` is a PHP language construct and cannot be disabled by
  `disable_functions`. Code using `eval` is still contained by the low-privilege
  user, directory isolation, read-only site files and disabled command execution.
- **Human verification**: built-in SHA-256 proof-of-work (fixed difficulty 5),
  self-hosted [Cap](https://capjs.js.org/), Google reCAPTCHA, hCaptcha or Cloudflare
  Turnstile. Cap scripts and WASM files are served locally; no third-party CDN is
  contacted. External providers receive the visitor token at their siteverify API;
  their Site Key / Secret Key are stored in `DATA_DIR/firewall.json` (mode `0600`)
  and are only returned to an authenticated admin. The admin-only trial page
  (`/_pc/hc-test`) verifies without issuing a visitor cookie.

## Deployment checklist

- Serve the panel over HTTPS (see `deploy/nginx.example.conf`).
- Keep `HOST=127.0.0.1` and expose it only through the reverse proxy.
- Use a strong admin password and do not reuse it.
- Run the service as root only if you need PHP to drop privileges to `pc-php` /
  `www-data`; otherwise PHP runs as the service user with the same sandbox flags.
- Keep `DATA_DIR` private (default `0600` JSON files) and `SITES_DIR` readable by the
  PHP user (e.g. `chmod 755 /var/lib/sitedeck /var/lib/sitedeck/sites`).
- Back up `DATA_DIR` and `SITES_DIR` regularly.
