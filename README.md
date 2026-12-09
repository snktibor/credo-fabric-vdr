# credo-fabric-vdr

[![CI](https://github.com/snktibor/credo-fabric-vdr/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/snktibor/credo-fabric-vdr/actions/workflows/ci.yml?query=branch%3Amain)

A DID resolver and an AnonCreds registry that let a [Credo](https://github.com/openwallet-foundation/credo-ts)
agent use the Hyperledger Fabric VDR (the `vdrchaincode` of
[fabric-vdr-core](https://github.com/snktibor/fabric-vdr-core)) as its verifiable data registry.
With it a Credo agent can publish a DID, a schema, a credential definition and a revocation
registry on Fabric, issue and verify credentials over DIDComm, and revoke them.

## Why AnonCreds v1

The chaincode was built for AnonCreds v2 objects. The agent frameworks in use today, Credo
among them, issue and verify AnonCreds v1 credentials only (CL signatures, `CL_ACCUM`
revocation with tails files); none of them speaks v2 yet. So this adapter writes through the
chaincode's v1 profile, which stores the v1 objects in their own shape under
`<issuer DID>/anoncreds/v1/<TYPE>/<UUIDv7>`. Schemas look the same in both versions and keep
their `/anoncreds/v2/SCHEMA/` identifier. A request for a v2 credential definition or
revocation registry gets a clear `unsupportedAnonCredsMethod` error instead of an object Credo
could not use.

The v1 profile lives on the
[`feat/anoncreds-v1-profile`](https://github.com/snktibor/fabric-vdr-core/tree/feat/anoncreds-v1-profile)
branch of fabric-vdr-core, apart from its `main`. It is specified in §8.7 of the method
specification there,
[`docs/anoncreds-method.md`](https://github.com/snktibor/fabric-vdr-core/blob/feat/anoncreds-v1-profile/docs/anoncreds-method.md)
(version 0.4.0).

## What is in it

| Piece | Does |
|---|---|
| `FabricVdrClient` | Connects to one peer through the Fabric Gateway and runs `VdrContract` transactions. The Fabric identity (certificate and key) is read from files at run time. |
| `signDidJwt` | Signs the ES256 DID-JWT the chaincode requires on every write, with the P-256 key the agent holds for the issuer DID. The token is bound to the deployment (`aud`), to the call (`txd`, a digest of the method and its arguments) and to one use (`jti`). |
| `FabricVdrDidRegistrar`, `FabricVdrDidResolver` | Create and resolve `did:vdr` DIDs. A new DID gets one P-256 key, kept in the agent's wallet. |
| `FabricVdrAnonCredsRegistry` | The `AnonCredsRegistry` of Credo: schemas, credential definitions, revocation registry definitions and status lists. |
| `HttpTailsFileService` | The issuer side of tails files: serves each new tails file over HTTP under the URL that goes into the revocation registry definition. Holders download it with Credo's own tails service, which checks its hash. |

### Revocation and the version guard

Every status list on the ledger carries a `version` that each write increments. The registry
remembers the version of the newest list it has read, and Credo reads the list right before it
computes an update. A revocation therefore goes out as `updateRevRegEntryIfGuardsUnchanged`
with that version as a guard: if anyone wrote the list in between, the chaincode refuses the
write instead of overwriting their revocations.

The `options` of Credo's `updateRevocationStatusList` can add more:

```ts
await agent.modules.anoncreds.updateRevocationStatusList({
  revocationStatusList: { revocationRegistryDefinitionId, revokedCredentialIndexes: [1] },
  options: {
    // also require another registry, v1 or v2, to be unchanged
    guards: [{ revocationRegistryDefinitionId: otherRegistryId, expectedVersion: 4 }],
    // or: unguarded: true, a plain updateRevRegEntry
  } satisfies FabricVdrStatusListOptions,
})
```

`getRevocationStatusList(id, timestamp)` reads the history of the list and returns the last
revision written at or before `timestamp`, so a holder and a verifier asking about the same
time get the same list. Its metadata carries that revision's `version`.

## Using it

```ts
const client = await FabricVdrClient.connect(fabloIdentity(cryptoConfigDir, 1, 7041))

const agent = new Agent({
  config: {},
  dependencies: agentDependencies,
  modules: {
    anoncreds: new AnonCredsModule({
      anoncreds: NativeAnoncreds,
      registries: [new FabricVdrAnonCredsRegistry(client)],
      tailsFileService: new HttpTailsFileService({ tailsDirectoryPath, publishDirectory }),
    }),
    dids: new DidsModule({
      registrars: [new FabricVdrDidRegistrar(client)],
      resolvers: [new FabricVdrDidResolver(client)],
    }),
    // askar, didcomm, ...
  },
})
```

`demo/agent.ts` has a complete agent with a wallet and DIDComm (issue-credential v2,
present-proof v2). An issuer calls `listen()` on its `HttpTailsFileService` before it
registers a revocation registry.

## Running the tests

Node 20.19 or later. The unit tests need nothing else:

```bash
npm install
npm test
```

CI also runs `npm run format:check` (Prettier) and `npm run typecheck`.

The live test and the demo need a Fabric network with the VDR chaincode, built from the
`feat/anoncreds-v1-profile` branch of fabric-vdr-core. They expect the three-organisation network of
fabric-vdr-core's `bench/fablo/3org-raft.json`: channel `my-channel1`, chaincode `vdrchaincode`,
and the gateways of the first peer of Org1, Org2 and Org3 on ports 7041, 7061 and 7081. With
[Fablo](https://github.com/hyperledger-labs/fablo) 2.6.0, in the directory that holds this checkout:

```bash
git clone -b feat/anoncreds-v1-profile https://github.com/snktibor/fabric-vdr-core.git
(cd fabric-vdr-core && mvn -q -B clean package -DskipTests && docker build -t vdr-chaincode:bench .)
mkdir fablo-3org && (cd fablo-3org && fablo up ../fabric-vdr-core/bench/fablo/3org-raft.json)
```

The identities are read at run time from the network's `crypto-config`. The tests look for it in
`fablo-3org/` next to this checkout; set `VDR_CRYPTO_CONFIG` if the network lives elsewhere.

```bash
npm run test:live
```

It publishes a DID, a schema, a credential definition and two revocation registries made by
anoncreds-rs, checks that the chaincode refuses a token signed with a foreign key, revokes under
the guard, resolves the list at past times, and races two guarded and two unguarded revocations.

## The demo

`npm run demo` runs the whole story on the same network with three Credo agents on three
organisations: the University issues a diploma to Alice, Alice proves her degree to an
Employer, the University revokes the diploma, and the same proof is rejected. Two issuers then
race to revoke, first without the guard (both writes commit), then with it (one commits). Every
step is printed, and `report.json` in `DEMO_RUN_DIR` (a temporary directory if unset) records
each transaction with its block and validation code. The agents listen for DIDComm on
`DEMO_PORT_BASE` (9101) and the ports above it.

## The admin tool

`admin/` is a small read-only tool for looking at what the registry holds and how its
revocation registries changed. It reads through Org1's peer as `User1`, an ordinary member,
and only evaluates: it has no code path that submits a transaction.

```bash
npm run admin -- list                      # how many DIDs, schemas, cred defs, registries
npm run admin -- list registries           # also creddefs, schemas, dids
npm run admin -- show <revRegDefId>        # definition, current state, every revision
npm run admin -- compare <id> <id> ...     # several registries side by side, block by block
npm run admin -- serve                     # the same as web pages on http://127.0.0.1:8090
```

`--json` prints the data instead of a table, and `--labels names.json` puts names such as
"University" next to DIDs and object ids, which the ledger does not store.

The history of a registry comes from `getRevRegEntryHistory`: version, transaction id and time of
every write. The block number of each write comes from the channel's query system chaincode
(`qscc`). `compare` lines several registries up by block. Two writes in the same block were
endorsed against the same state, so after the demos it shows the effect of the guard directly:
in the unguarded race both registries move in one block, in the guarded race only one does, and
the other keeps its version.

`npm run screenshots` regenerates `docs/screenshots/` from the live network. It takes the registry
ids and the parties' names from the newest passing report of two demos, the credo demo above and a
self-orchestration demo in which two suppliers race to withdraw an order, whose run directories
sit next to this checkout (`credo-demo/runs/`, `self-orchestration/runs/`). Every value on the
pages is read from the ledger. The pages are captured 640 CSS pixels wide at three device pixels per CSS pixel, so
at a printed width of 15 cm the body text comes out at about 10 pt.

## Limits

- `did:vdr` DIDs can be created and resolved, not updated or deactivated through Credo.
- Tails files are served over plain HTTP from the issuer's machine. A deployment would put them
  behind TLS on a host the holders can reach.
- Status list times come from the transaction timestamp, which the submitting client declares
  (the chaincode allows it 30 seconds of skew).
- Nothing is cached: every read goes to the ledger. The admin tool's registry list reads the
  current entry of every registry, one query each.
- The admin tool shows the writes that committed. A write that lost a race (`MVCC_READ_CONFLICT`)
  is in its block as an invalid transaction, but the tool does not look for it.

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to build, test and send changes, and
[SECURITY.md](SECURITY.md) for how to report a vulnerability. The project follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

Licensed under the [Apache License 2.0](LICENSE).
