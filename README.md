# credo-fabric-vdr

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

The v1 profile is specified in §8.7 of the method specification,
`fabric-vdr-core/docs/anoncreds-method.md` (version 0.4.0).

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

The live test needs the three-organisation Fablo network of `vdr-network` with a chaincode that
has the v1 profile. It reads the Org1 admin identity from the network's `crypto-config` at run
time; set `VDR_CRYPTO_CONFIG` if the network lives elsewhere.

```bash
npm run test:live
```

It publishes a DID, a schema, a credential definition and two revocation registries made by
anoncreds-rs, checks that the chaincode refuses a token signed with a foreign key, revokes under
the guard, resolves the list at past times, and races two guarded and two unguarded revocations.

## The demo

`../run-credo-demo.sh` in `vdr-network` runs the whole story with three Credo agents on three
organisations: the University issues a diploma to Alice, Alice proves her degree to an
Employer, the University revokes the diploma, and the same proof is rejected. Two issuers then
race to revoke, first without the guard (both writes commit), then with it (one commits). It
writes a report and checks it. Recordings are under `vdr-network/credo-demo/`.

## Limits

- `did:vdr` DIDs can be created and resolved, not updated or deactivated through Credo.
- Tails files are served over plain HTTP from the issuer's machine. A deployment would put them
  behind TLS on a host the holders can reach.
- Status list times come from the transaction timestamp, which the submitting client declares
  (the chaincode allows it 30 seconds of skew).
- Nothing is cached: every read goes to the ledger.

## License

Apache-2.0
