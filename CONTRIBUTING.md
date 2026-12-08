# Contributing to credo-fabric-vdr

Thank you for your interest in contributing! This document describes how to build and test
the project and what we expect from pull requests.

## Building and testing

Prerequisites: Node 20.19 or later. The live test and the demo also need Docker and a running
Fabric network; the [README](README.md#running-the-tests) shows how to bring one up.

```bash
npm install
npm test                 # unit tests (no network needed)
npm run typecheck        # tsc, no output
npm run format           # Prettier; npm run format:check is what CI runs
npm run test:live        # against a live network
```

## Pull request expectations

- **One logical change per PR.** Keep refactoring, formatting and functional changes in
  separate commits.
- **Checks must be green**: `npm test`, `npm run typecheck` and `npm run format:check` pass (CI
  runs all three). If your change touches what the live test covers, run `npm run test:live`
  against a fresh network and say so in the PR description.
- **New behaviour needs tests.** Logic that runs without a network gets a unit test (a fake
  `FabricVdrClient` is enough for the read side, see `test/registry.test.ts`); a change in
  what goes to the chaincode needs a step in the live test.
- **Follow the chaincode, do not work around it.** Identifiers, the DID-JWT and the status list
  payloads must stay as the method specification of
  [fabric-vdr-core](https://github.com/snktibor/fabric-vdr-core) defines them. If the adapter
  needs something the chaincode does not offer, open an issue there first.
- **No keys or credentials in the repository.** Fabric identities and wallets are read at run
  time; `.gitignore` keeps them out, and CI scans every push with gitleaks.
- Document exported classes and functions in the style of the surrounding code (TSDoc).

## Reporting issues

Use the issue tracker for bugs and feature discussions. For suspected security
vulnerabilities, **do not open a public issue**: follow [SECURITY.md](SECURITY.md).
