# Security

This kit is pre-release and has not been run against a real VTA, mediator or phone (see `docs/assumptions.md`, "Not run").
Do not use it to protect real data yet.

Report a suspected vulnerability privately, not in a public issue: use GitHub's private vulnerability reporting for this
repository ("Security" tab, "Report a vulnerability") once it is enabled, or contact the maintainers. Include the version or
commit, what you did and what you saw. Never include a real access token, key or grant in a report.

Design rules that are security properties (and have tests): no operation, log, error or event carries an access token; a new
connection is unconfirmed and cannot write until confirmed; demo and example sources hold no task URI, key or token.
