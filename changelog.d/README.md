# Changelog fragments

This directory holds "newsfragments" for [towncrier](https://towncrier.readthedocs.io/), compiled into `CHANGELOG.md` at release time.

## Adding a fragment

Create one file per change: `changelog.d/<name>.<type>.md`

- `<name>` is either an issue/PR number (e.g. `42`) or, if there isn't one, an orphan name prefixed with `+` (e.g. `+declarative-settings`).
- `<type>` is one of:
  - `feature` - a new user-facing feature
  - `change` - a change to existing behavior
  - `fix` - a bug fix
  - `doc` - documentation-only change
  - `removal` - a removed feature or deprecation
  - `misc` - internal change with no user-facing content (file may be empty)

The file's content is a short, one-line, user-facing description of the change, written in the past tense.

Example: `changelog.d/+declarative-settings.change.md`

```
Migrated settings UI to Obsidian's new declarative settings API (requires Obsidian 1.13.0+).
```

## Building the changelog

Run at release time (not per-change):

```
towncrier build --version <new-version>
```

This consumes all fragments in this directory and appends a new section to `CHANGELOG.md`.
