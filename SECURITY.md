# Security Policy

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
discussions, or pull requests.**

Instead, report them privately by e-mail to:

> **<sinka.tibor@edu.bme.hu>**

Please include as much of the following as you can:

- A description of the vulnerability and its impact (e.g. a write signed for the wrong DID,
  a status list resolved for the wrong time, a key leaving the agent's wallet).
- Steps to reproduce, ideally as a failing test.
- Affected version / commit hash.

A vulnerability in the chaincode itself belongs to
[fabric-vdr-core](https://github.com/snktibor/fabric-vdr-core/blob/main/SECURITY.md).

## What to expect

- We will acknowledge your report within **7 days**.
- We will investigate, keep you informed of progress, and agree on a coordinated
  disclosure date with you, normally within **90 days** of the report.
- Once a fix is released, we will credit you in the release notes unless you
  prefer to remain anonymous.

## Scope notes

This is a prototype adapter. The following are *known, documented* limitations rather
than reportable vulnerabilities (see the README's [Limits](README.md#limits)):

- Tails files are served over plain HTTP from the issuer's machine.
- Status list times come from the transaction timestamp, which the submitting client
  declares within the chaincode's allowed skew.
- The admin tool's web server has no authentication; it binds to 127.0.0.1 and only reads.
