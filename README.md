# credo-fabric-vdr

An AnonCreds registry and a DID resolver that let a [Credo](https://github.com/openwallet-foundation/credo-ts)
agent use the Hyperledger Fabric VDR (`vdrchaincode`) as its verifiable data registry.

Status: the DID method and schemas work; credential definitions, revocation registries and
status lists follow.

## Running the tests

The unit tests need nothing else:

```bash
npm install
npm test
```

The live test needs the three-organisation Fablo network of `vdr-network` with `vdrchaincode`
deployed. It reads the Org1 admin identity from the network's `crypto-config` at run time;
point `VDR_CRYPTO_CONFIG` elsewhere if the network lives in another directory.

```bash
npm run test:live
```

## License

Apache-2.0
