# Dev path (Vite) sends no security headers on HTML

Status: needs-triage

Source: pre-release security audit (low). Production Caddy adds CSP, X-Frame-Options and related headers; the Vite dev server on 5173 sends none on HTML. Dev only and loopback-bound by default, but it hides CSP regressions until production. Decide whether to mirror the headers via a Vite plugin (note HMR needs relaxed script-src/connect-src).
