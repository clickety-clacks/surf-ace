# Shared protocol source

`outbound.ts` exports the outbound fleet types, binary part codec and
journal helpers. Its wire types are generated from `../outbound.schema.json`.

`index.ts` contains the presentation and native bridge types used by
Electron. The Apple authority conformance fixture is in
`../vectors/authority-conformance.json`.
