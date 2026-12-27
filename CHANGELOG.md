## [0.1.2] - 2026-12-27

- **False-positive/edge-case fixes**: failed Radius list is an unknown online state (ok false, online omitted) in both
  verify and provision; strict port/host validation (no hex/colon/out-of-range); JS-side WinRM helper timeout with kill and
  secret scrubbing in errors; deleted box results cleaned; box provision without Radius access is stored and audited;
  deployment provision refuses zero boxes and audits the failure. The box view loads its stored result, blocks concurrent
  actions, pairs passwords per non-empty line (preserving spaces) and reports malformed box lines/mismatched password
  counts instead of silently dropping targets; make form validates https/transport/port/basic-HTTPS combinations.
- Tests: list-failure verify/provision, zero-box deployment, stored-result view and pairing helpers, updated validations.

# Changelog

## [0.1.1] - 2026-12-25

- **Security/false-positive fixes**: WinRM HTTPS validates server certificates by default (`HYP_RADIUS_INSECURE_TLS=1`
  is an explicit lab opt-out); Basic auth over plain HTTP is refused; host/port/transport are validated in both core
  and the Python helper; direct Git installs verify the Authenticode signature and installer exit code; Radius
  provider calls time out after 60s; marker parsing ignores marker text echoed inside CLIXML errors.
- **Verification state fix**: `verify` and `provision` now report `ok: false` when Radius reports offline, when
  `pi-env` is missing, or when the Radius list fails — a local relay status of connected can no longer mask offline.
- Audit appends are locked and one-line.
- Tests: offline/not-installed verify, offline-vs-relay provision, basic/HTTP and host validation, marker echo parsing.

## [0.1.0] - 2026-12-25

- Initial release.
- `hyp.radius.box`: WinRM inspect, Git Bash bootstrap, automatic Radius enrollment via the Pi's Radius access, one-time install, persistent AtStartup user/SYSTEM service and online verification. Passwords are method-only.
- `hyp.radius.workspace`: quiet workspace kind (`showsThings: false`) with a board of its box cards for machine segmentation.
- `hyp.radius.deployment`: batch `segment` and `provision` into a Radius workspace.
- WinRM helper uploads long PowerShell scripts in chunks to avoid Windows PowerShell's -EncodedCommand length limit, and strips no secrets into results.
- Shared hash-chained audit lines; stored results registry without secrets.
- Unit tests (mocked WinRM/Radius provider), workspace segmentation tests, page tests.
