# Pull request

## Summary

What changes and why.

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Documentation
- [ ] Refactor
- [ ] Other (describe)

## Verification

Commands you ran and their result (see `CONTRIBUTING.md`):

```sh
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

If a check cannot run in your environment, say so.

## Checklist

- [ ] One coherent change in this pull request
- [ ] `CHANGELOG.md` updated for user-visible changes
- [ ] No em dashes or en dashes added (repo convention in `AGENTS.md`)
- [ ] No tokens, browser profiles or captured user data included
- [ ] Linked issue: `Closes #...`
