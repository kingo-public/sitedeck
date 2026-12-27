# Contributing

Issues and pull requests are welcome.

1. Fork the repository and create a topic branch.
2. Keep the project dependency-light: the runtime uses only Node.js built-ins plus
   the Cap packages (`@cap.js/*`) and `pako`.
3. Run `node --check` on changed JS files and test the setup → create site → upload →
   rollback → broadcast → force-refresh flow locally with an isolated `DATA_DIR`.
4. Never commit runtime data (`data/`), `node_modules/`, credentials or deployment
   secrets.
5. Describe user-visible changes and any security implications in the PR.
