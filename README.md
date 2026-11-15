# LaMarge TypeScript SDK

Client of the [LaMarge API](https://docs.lamarge.trade): sign-in, transfers, takes and market making, with every signature checked before it is asked for.

| Package | Directory | Install | Tags | Licence |
| --- | --- | --- | --- | --- |
| `@lamarge/sdk` (TypeScript) | [sdk/](sdk/README.md) | `npm install @lamarge/sdk` | `sdk-vX.Y.Z` | MIT |

This repository mirrors each release from LaMarge's repository, where the SDK is developed next to the server and the API's contract: `docs/api/api-reference/openapi.yaml` is that contract's public part, `server/src/lighter_sig/vectors.json` the Lighter vectors the checks are tested against. Changes are made upstream; issues are welcome here. The Rust SDK, `lamarge` on crates.io, is developed in [snowbl-capital/lamarge-sdk-rs](https://github.com/snowbl-capital/lamarge-sdk-rs).
