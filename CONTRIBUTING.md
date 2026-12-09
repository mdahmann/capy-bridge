# Contributing

Thanks for looking. This is a small project with one maintainer, so please open an issue before a large change.

## Working on it

```sh
npm ci
npm run contract -- --openapi /path/to/openapi.json   # once; see INSTALL.md
npm test            # the whole suite, about ten seconds
npm run test:serial # the same, one file at a time
npm run build
node --test tools/contract-audit/audit.test.mjs
```

Node 22.13 or newer. This project has no install, test or build hook that downloads anything. Dependencies such as esbuild do have install scripts of their own; `npm ci --ignore-scripts` skips them and everything here still works.

## What a change needs

- A test that fails without it.
- No new runtime dependency without discussion. The Worker bundles two packages; each addition changes `THIRD-PARTY-NOTICES.md`.
- No third-party logos, artwork, mascots, screenshots or look-alike design, and nothing that suggests a partnership. Other products are named only to say what this works with.
- Nothing of Capy's in the repository: no API description, no generated contract, no schema or description text copied into code, tests or fixtures, no built Worker. Fixtures use made-up operations.
- No real names, account ids, addresses, keys or tokens in code, tests, fixtures or commit messages. Use obviously synthetic values such as `user_agent`, `project_1`, `owner@example.com`.
- Features outside v0.1 stay off unless a setting turns them on.
- `TARGET` values and event identities must not change for an install that already runs; `tests/generic-target.test.mjs` pins this.

## Security problems

Do not open a public issue. See [SECURITY.md](SECURITY.md).

## Licence

By contributing you agree that your contribution is licensed under the MIT licence in [LICENSE](LICENSE).
