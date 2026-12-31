# GitHub Release Notes Template

Write for someone who wants to know what changed in production: the release is already live. Lead with impact, not implementation.

## Structure

```markdown
## Highlights

<!-- 1-3 sentences: what this release brings, in plain language. -->

## Breaking Changes

<!-- Only if there are breaking changes. What broke, what to do about it. -->
<!-- Omit this section if there are none. -->

## What's New

<!-- New capabilities. Each bullet: what users/operators can now do. -->
<!-- Omit if none. -->

## Improvements

<!-- Enhancements to existing behavior: reliability, performance, UX. -->
<!-- Omit if none. -->

## Fixes

<!-- What was broken and how it's fixed. -->
<!-- Omit if none. -->

## Task Versions

<!-- List any task version bumps: "**taskName** v3 → v4 — one-line summary of what changed" -->
<!-- Omit if no versions were bumped. -->

## Internal

<!-- Refactors, CI, dependencies — one line each, keep brief. -->
<!-- Omit if nothing notable. -->

## Contributors

<!-- One line thanking everyone who authored code in this release, by @username: -->
<!-- "Thanks to @user1, @user2 and @user3 for contributing to this release." -->
```

## Rules

- **Group related commits into single bullets** — don't list every commit
- **Lead with user/operator impact**: "Logs now persist across container restarts" not "Add logPersistence.ts module"
- **Reference PRs/issues** where relevant: `(#123)`
- **Skip trivial changes** (typos, formatting) unless they're the only changes
- **Always include the "Contributors" section** — GitHub builds the release page's contributor avatar list from the users @-mentioned in the release body, not from the commits. Without mentions, only the release author is shown. Use the usernames collected in Step 2 of the skill; never guess usernames from commit author names
- **Omit empty sections entirely**
