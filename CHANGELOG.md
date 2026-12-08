# Changelog

All notable changes to this package are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html): before 1.0, a minor version may break. Versions up to 0.17.0 are described in this repository's issues.

## [Unreleased]

## [0.23.2] - 2026-12-08

### Fixed

- A sweep no longer leaves part of the payment unpaid when the best level, drawn to its capacity, leaves less than every later level's `min_fill`: that level gives up what a later level's smallest part costs, and the later level takes the rest, as the server now matches. `checkQuote` refused such an amount (`no price meets the minimum`), which kept a route's second take waiting while the book held enough.

## [0.23.1] - 2026-12-07

### Fixed

- From a Polymarket or GMX origin, a LaMarge part that ends unpaid no longer has the rest of its share withdrawn to the wallet for a bridge no quote priced: that rest stays at the origin, unallocated as `lamarge_unpaid`. LaMarge could refuse such a bridge once the funds had left (`slippage`), leaving them in the wallet. A withdrawal an earlier version already counted keeps its amount.

## [0.23.0] - 2026-12-07

### Fixed

- An Aster withdrawal to Arbitrum or Ethereum is signed at that chain's id, as is its envelope (`signatureChainId` included): signed at BSC's, Aster refused each one to Ethereum as an invalid signature. `asterWithdrawal`, `checkWithdrawal`, `readVenueTransfer` and `asterWithdrawalEnvelope` follow the chain; `asterWithdrawalChain(typed)` reads it. A withdrawal to BSC is unchanged.

## [0.22.0] - 2026-12-03

### Added

- Venue transfers built and read without LaMarge's server, in `@lamarge/sdk/protocol`, for a client that moves its own funds: `hyperliquidSendAsset` (USDC to the signer's own HyperEVM address, or to another account), `polymarketWithdrawal`, `polymarketSend`, `asterWithdrawal` (to the account's own address on BSC, Arbitrum or Ethereum, the fee on top) and `asterSend`. Each pays the recipient its caller names, a contract wallet included, in the exact shape the server prepares. `readVenueTransfer(typed, venue)` reads one back as a `VenueTransfer` (kind, account, recipient, chain, amount, cost, `sourceDex`, Aster's `clientTranId`, signing time), refusing any field, domain, token or chain the venue would not move as asked, and judging no recipient, amount or time. `decimalText` writes base units as the decimal text venues sign; `HYPERLIQUID_BRIDGE` is USDC's HyperCore system address.

### Changed

- `checkWithdrawal` and `checkSend` read the transfer with `readVenueTransfer`, then compare it with the request: they accept and refuse what they did, and a Polymarket send whose `op` differs from what its `data` hashes is now refused as `data` before its `to` is compared.

## [0.21.0] - 2026-12-03

### Added

- `withdraw` withdraws from Aster to the signer (`venue: "aster"`, `to: "signer"`), on BSC or on the chain `chain_id` names (42161 Arbitrum, 1 Ethereum): Aster limits each chain on its own, and `GET /v1/withdrawals/chains` (`client.call("getWithdrawalChains")`) lists each chain's withdrawable amount and fee. It checks the prepared `Action` (that chain, Aster's fee at most 2 USDT on top of `amount`), signs it, then signs the envelope Aster relays it in (`asterWithdrawalEnvelope`, shown to `beforeSigning` first) when first submitted; a resumed one is submitted without a new envelope unless the server never recorded it.

### Changed

- `checkWithdrawal` and `checkTransfer` take an optional last argument, the chain id an Aster withdrawal was asked to go to (BSC by default, as before): BSC, Arbitrum or Ethereum, its `destination Chain` exactly that chain's name (`ASTER_WITHDRAW_CHAINS`), still signed at BSC's chain id. Aster limits each chain on its own; `POST /v1/withdrawals/prepare` takes the chain as `chain_id`, and `GET /v1/withdrawals/chains` lists each chain's withdrawable amount and fee.

## [0.20.0] - 2026-12-01

0.19.0 was tagged but never published to npm: this release also carries its changes.

### Changed

- GMX's current MultichainTransferRouter, `0xc993ef170859dae0241a3c12b8186e456fa1c1b0`: GMX retired `0x3f6772b95423fc03264adf90efb8a9922b6c8c6e` on 2026-11-27, and it refuses every call since. `GMX_TRANSFER_ROUTER` and `VENUE_DEPOSITS.gmx` name the new router, and `gmxTransferOut` encodes its `transferOut` with GMX's six-field `BridgeOutParams`, no bridge provider and a zero bridge fee (selector `0x794778ef`): a transfer, route or move from GMX sends it, and `inspectDirectTransaction` accepts only it. Older versions send the retired router's call, which reverts. A bridge into a GMX account calls the new router, so this version refuses the orders an older server asks for, and older versions refuse the new ones.
- A bridge into a Polymarket, GMX or Aster account credits it the whole output, not only the part's floor: nothing is left in the recipient's wallet. The router's calls are checked against the new ones (`RelayCredit` on Polygon and BSC, the whole balance to GMX's vault on Arbitrum), so this version refuses the orders an older server asks for, and older versions refuse the new ones. `account_credit` is the least credited, `wallet_surplus` zero.
- A unified Hyperliquid account can start a HyperCore bridge: a bridge's `source_dex` names the dex its send leaves from (`""` perps, `spot` for a unified account), and `bridge` and `moveFunds` sign the `SendAsset` to Relay's depository from it. `bridgeSendAsset(amount, nonce, sourceDex)` in `@lamarge/sdk/protocol` takes it and refuses any other value, before the nonce mapping is signed.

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

[Unreleased]: https://github.com/snowbl-capital/lamarge-sdk-ts/compare/v0.22.0...HEAD
[0.22.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.22.0
[0.21.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.21.0
[0.20.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.20.0
[0.19.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.19.0
[0.18.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/sdk-v0.18.0
