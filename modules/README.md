# modules/

Optional modules (the connect service, the OIDC bridge, an HTTP Binding or OAuth adapter) live here, later (plan steps 13
and after). A module points at the core and nothing in the core points at a module.

Nothing outside this directory may depend on it: the Cargo workspace members are `crates/*`, the npm workspaces are
`packages/*` and `examples/*`. CI deletes this directory before it runs the native tests; if that breaks the build, the
core has grown a dependency on a module and the change is wrong.

Each module's README says, and its discovery answer says, where end-to-end proof stops (note §3.1, rule 6).
