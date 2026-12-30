# Information

- The base branch for this repository is `main`.
- The package manager used is `pnpm`.

# Validations

Run `pnpm check` and `pnpm test` after changing any code.

# This project uses "effect"

Before writing any code, YOU MUST read `node_modules/effect/AGENTS.md` fully.

# Changesets

Every pull request should include a changeset describing the changes made.
Changesets are added to the `.changeset/` directory.

There should one be ONE changeset per pull request.

# Specifications

To learn more about previous and current specifications for this project, see
the `.specs/README.md` file.

# StateClause

- Keep `vendor/stateclause` independent. Use `pnpm sync:stateclause` to refresh its compiler archive and `pnpm gen:policies` after editing `policies/*.sc`.
- Read [the integration contracts](docs/ARCHITECTURE-STATECLAUSE.md) before changing a policy boundary.
- Use [Backlog.md](.agents/skills/backlog-workflow/SKILL.md) through its CLI for tracked work. The pinned project skills live under `.agents/skills/`.
- This fork is marked `private` in package.json. Do not publish to npm or force-push StateClause master. Use a separate `fix/clanka-*` branch for vendor fixes.
