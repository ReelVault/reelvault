# Security policy

ReelVault Server is part of the [ReelVault organization](https://github.com/ReelVault).
The shared security policy — supported versions, scope, reporting steps and what to
expect — is maintained in
[ReelVault/.github/SECURITY.md](https://github.com/ReelVault/.github/blob/main/SECURITY.md).

Report vulnerabilities privately through
[GitHub Security Advisories](https://github.com/ReelVault/reelvault/security/advisories/new)
on this repository; do not open a public issue.

The server executes installed plugins inside its process with the capabilities
declared in `plugin.json` (v2 plugins require explicit administrator consent).
A capability check that can be bypassed, a declared-host or quota restriction
that is not enforced, or a way for an unprivileged caller to reach an admin or
cross-account resource is in scope.
