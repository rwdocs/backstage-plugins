# Repository guide

See [package.json](package.json) for the pinned Yarn version and available commands.
When asked to release a specific version, run `yarn version:all <version>` and open a version-bump PR. Do not tag or publish.

## Invariants

- **Attribution is not authorization.** Reuse [shared attribution](plugins/rw-common/src/attribution.ts):
  the nearest explicit section claim wins, otherwise use the site-wide claim.
  Search and the site index must not invent separate rules.
- **Authorize the host site as the caller**, not the entity a section is attributed to.
  Comment reads also require `rwComment.read`. Filter inaccessible sites before
  paginating or counting aggregate results. See [site authorization](plugins/rw-backend/src/authorizeSite.ts).
- **Keep page identity separate from viewer links.** Use `siteRef` plus `sectionRef`
  and `subpath` for cross-surface page references. For indexing, use `listPages()`
  and the [shared listing projection](plugins/rw-common/src/siteListing.ts), not
  `getNavigation()`, which stops at section boundaries.
- **Keep notifications opt-in.** They consume resolved comment activity through
  the [rw-node extension point](plugins/rw-node/src/extensionPoints.ts).
  Keep that contract free of database and RW core dependencies.

See the [README](README.md) for setup and the [backend API guide](docs/backend-api.md)
for client contracts.
