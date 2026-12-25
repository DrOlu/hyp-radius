# Changelog

## [0.1.0] - 2026-12-25

- Initial release.
- `hyp.radius.box`: WinRM inspect, Git Bash bootstrap, automatic Radius enrollment via the Pi's Radius access, one-time install, persistent AtStartup user/SYSTEM service and online verification. Passwords are method-only.
- `hyp.radius.workspace`: quiet workspace kind (`showsThings: false`) with a board of its box cards for machine segmentation.
- `hyp.radius.deployment`: batch `segment` and `provision` into a Radius workspace.
- WinRM helper uploads long PowerShell scripts in chunks to avoid Windows PowerShell's -EncodedCommand length limit, and strips no secrets into results.
- Shared hash-chained audit lines; stored results registry without secrets.
- Unit tests (mocked WinRM/Radius provider), workspace segmentation tests, page tests.
