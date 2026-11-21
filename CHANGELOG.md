# Changelog

All notable changes to this package are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html): before 1.0, a minor version may break. Versions up to 0.17.0 are described in this repository's issues.

## [Unreleased]

## [0.19.0] - 2026-11-21

### Fixed

- `moveFunds`: a move whose LaMarge part fails no longer cancels a transfer whose Polygon conversion is still prepared or sent, which LaMarge refuses: it ends on the error that stopped it (for example a wallet short of the USDC to convert), not on `STATE_CONFLICT`. A cancellation refused or unanswered for any other transfer ends it the same way.

### Added

- `@lamarge/sdk/move`: `moveQuery(terms)`, the `quoteMove` query for a move's terms, and `moveVenue(endpoint)`, the LaMarge venue an endpoint maps to (none for a wallet on BSC).

## [0.18.0] - 2026-11-15

### Added

- `@lamarge/sdk/move`: `moveFunds(client, signer, request, options)` runs a move, resumable from its store: LaMarge fills what it can at the caller's floor and Relay bridges the rest. `movePlan` reads the plan a move follows; `bridge`, `waitForBridge` and `MovePending`. Every bridge payload is rebuilt and checked before signing: Relay's depository, router and solver are pinned and the order id is recomputed. `sequential: true` makes a two-take LaMarge route end before the bridge starts.
- Relay checks in `@lamarge/sdk/protocol`.
- An optional `Signer.prepare(chainId)`, called before an Aster payment is issued again (for example to switch the wallet's chain), returning an undo.

### Removed

- Resuming route checkpoints saved by 0.14.0 and earlier, and withdrawals stored before sends.
- `getTradeShareImage`.

[Unreleased]: https://github.com/snowbl-capital/lamarge-sdk-ts/compare/v0.19.0...HEAD
[0.19.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.19.0
[0.18.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/sdk-v0.18.0
