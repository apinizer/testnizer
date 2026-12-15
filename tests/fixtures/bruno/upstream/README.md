# Upstream Bruno test files

Unmodified files from the Bruno repository, used by `tests/main/import-bruno-upstream.test.ts`
to check that the Bruno import (issue #355) reads files Bruno itself writes and tests against.

- Repository: https://github.com/usebruno/bruno
- Commit: `f0da592b997adefea1a64aa5b657c9f5a9ea90cc` (2026-12-15)
- License: MIT (`license.md` at the repository root), Copyright (c) 2022 Anoop M D, Anusree P S
  and Contributors

| Here | Source path at that commit |
|---|---|
| `bru/` | `packages/bruno-tests/collection/` (a subset: `bruno.json`, `collection.bru`, `environments/Local.bru`, `ping.bru`, `asserts/test-assert-combinations.bru`, `auth/digest/folder.bru`, `auth/inherit auth/inherit Bearer Auth 200.bru`, `echo/echo json.bru`, `echo/echo multipart.bru`, `graphql/spacex.bru`) |
| `yml/` | `packages/bruno-tests/yml-collection/` (a subset: `opencollection.yml`, `environments/Local.yml`, `environments/Prod.yml`, `response-time/folder.yml`, `response-time/delayed-body.yml`, `variable-datatypes/folder.yml`, `variable-datatypes/form-urlencoded.yml`, `variable-datatypes/multipart.yml`, `variable-datatypes/typed-vars.yml`) |

The values in these files (tokens, passwords, client ids) are Bruno's own test placeholders.

The other fixtures in `tests/fixtures/bruno/` are ours:

- `bru/` is hand-written Bru lang.
- `yml/` is the same collection written by Bruno's own `@usebruno/filestore` 0.15.0 stringifiers
  (`stringifyRequest` / `stringifyFolder` / `stringifyCollection` / `stringifyEnvironment`,
  `format: 'yml'`), with one hand edit: a `config.proxy` block in `opencollection.yml`, which the
  stringifier does not write from the `bruno.json` proxy shape.
- `bruno-shop.bruno.json` is the same collection in the shape of Bruno's JSON collection export
  (`packages/bruno-app/src/utils/collections/export.js`): secret environment values blanked, item
  types `http` / `graphql` / `grpc`.
- `bruno-shop.opencollection.yml` is the OpenCollection single file ("Share → Single File (YAML)"),
  assembled from `yml/`: the root document, `items[]` (a folder's `folder.yml` with its own
  `items[]`), `config.environments`, `bundled: true`.
