# Changelog

All notable changes to this package are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html): before 1.0, a minor version may break. Versions up to 0.17.0 are described in this repository's issues.

## [Unreleased]

## [0.26.0] - 2027-01-01

### Added

- Bridges through Across (`across`), between the signer's USDC wallets and to another's, on any two of Ethereum, Arbitrum, Base, Polygon, HyperEVM and BSC (Binance-Peg USDC, 18 decimals): `moveFunds` takes a plan's Across provider and `bridge` an Across bridge, `provider: "across"`. Its deposit is checked by `checkAcrossDeposit` (`@lamarge/sdk/protocol`) against the move's terms and the pins (`ACROSS_POOLS`, `ACROSS_MAX_EXCLUSIVITY_SECONDS`, `ACROSS_MIN_FILL_SECONDS`, `ACROSS_MAX_FILL_SECONDS`) and rebuilt by `acrossDepositData` before it is signed: exactly `amount_in` approved and deposited, the signer its depositor, so refunded on the origin when no relayer fills it, and the recipient paid at least the part's floor. It is then carried out as a CCTP burn is, and the signer pays the approval and the deposit in the origin's gas. Every quote now also names `across`, which a server before it skips; `providers` narrows it. On Ethereum and Base only the payer's own wallet receives, as with the other providers.
- Across bridges into an Aster, Polymarket or GMX account (`ACROSS_ACCOUNTS`), the signer's or another's: the deposit then pays Across's pinned handler (`ACROSS_DELIVERY`), and its message, rebuilt by `acrossMessage` from the venue, the recipient and the bridge's `account_credit`, credits the account with all it was paid. An account credited with less than that reverts the fill, and the signer is refunded on the origin.
- Across bridges from Polymarket, and from a Polygon pUSD wallet: `acrossDepositData` with `pusd` is the call to Across's pinned periphery (`ACROSS_PUSD`), approved for exactly that pUSD, which swaps it into at least 99.95 % as much native USDC and deposits that. A refund is that USDC, on Polygon.
- An Across deposit is signed only while its quote is at most 15 minutes old, or five ahead of the clock (`acrossQuotedNow`, `ACROSS_MAX_QUOTE_AGE_SECONDS`, `ACROSS_MAX_QUOTE_AHEAD_SECONDS`): its bridge is left to expire otherwise. From pUSD, Across counts a small time from the block, so such a deposit would never grow old.
- `refusedRecipient` and `BSC_USDC` (`@lamarge/sdk/protocol`): where no wallet receives, and Binance-Peg USDC on BSC.

## [0.25.0] - 2026-12-25

### Added

- Moves from the signer's USDC wallet on Base (8453) or Ethereum (1), by Relay to every venue account and by CCTP to Hyperliquid: `RELAY_WALLETS` pins both tokens. Every quote naming a provider also names `from_base` and `from_ethereum` (`WALLET_CHAINS`); a server plans a bridge from those chains only to a client naming them, so earlier versions are never planned one. The signer pays the approval and the deposit in ETH on that chain.
- Moves to the signer's own USDC wallet on Base or Ethereum, from every origin a bridge leaves, by Relay and, from USDC on another chain, by CCTP. With them the signer's stablecoins go between any two of Ethereum, Arbitrum, Base, Polygon and HyperEVM (USDC) and BSC (USDT). On Base and Ethereum only the payer's own address receives: a move to another throws "Only the payer's own wallet receives on this chain" before anything is asked or signed. Every quote naming a provider also names `to_base` and `to_ethereum`, without which a server plans no bridge there.

### Changed

- `beforeSigning`'s `venue` is `"wallet"` for a bridge from a chain without a LaMarge venue; `bridge.from.chain_id` names the chain. `bridge` threw there before.

## [0.24.7] - 2026-12-25

### Changed

- `moveFunds` signs a two-take route from Lighter or Aster at once (`RouteOptions.grouped`): the first take's delivery stays in LaMarge's escrow, which pays the second, so the payer's wallet sends nothing. Through GMX the second take needed the payer's own `transferOut`, and so gas on Arbitrum. `beforeSigning` sees such a route as `kind: "route"`. One LaMarge cannot group goes take by take as before, except through GMX: its take is released and the part ends unpaid. A route already running take by take goes on so.
- `RouteOptions.keepFloor` on a grouped route: a second take delivering less than `then.min_out` throws `RouteAbandoned` with nothing signed, and a continuation asks for that floor less what the route's own second take delivered, not for all of it again.

### Fixed

- `route` with `grouped` calls `onIntent` for a route already committed too, as after a lost store.
- `transfer` completes the replacement of a transfer whose cancellation the server answered with a 5xx or a 429. Such an answer may hide a cancellation that went through, yet the SDK forgot the replacement it owed, so the next run stopped on "Transfer cancelled". Nothing was signed at that point.

## [0.24.6] - 2026-12-22

### Fixed

- `moveFunds` from Aster withdraws at most what Aster's BSC chain shows withdrawable. Aster pays each of LaMarge's makers in whole millionths of USDT, rounded up, so what a move of a whole Aster balance leaves after its makers could exceed what Aster still lets go by a few millionths, the more so when its `amount_in` kept the balance's decimals past the sixth: the whole part was refused, unallocated as `withdrawal_refused`, and stayed on Aster. The withdrawal is now the part, at most the withdrawable, less Aster's fee, floored to a millionth; what it and the fee leave of the part, a millionth or more, is unallocated as `withdrawal_refused`. A run resuming one that stopped before signing decides again and sends what it signs on every later run. A resumed run gives that rest, and a sub-millionth remainder, the first run's reason: it said `lamarge_unpaid`. A withdrawable that leaves less than the part's floor still withdraws nothing.

## [0.24.5] - 2026-12-21

### Added

- A move candidate's step (`MoveStep`) carries `gain`: what a take delivers beyond what it takes, at par, in the destination token's base units, its `fee` then `"0"`. A route through another venue may cost on one leg and gain on the next: each step showed only its cost, so a candidate's steps could add up to more than its `fees.lamarge`, which nets them. `null` on other steps; absent from a server before it.

## [0.24.4] - 2026-12-21

### Fixed

- `moveFunds` from Aster floors the part it withdraws to BSC, less Aster's fee, to a millionth of USDT, the six decimals the withdrawal's own check reads, instead of Aster's eight payout decimals. A part with more decimals, as what LaMarge's makers leave of a move almost always is, was prepared by the server with them, and the check refused to sign it ("Invalid decimal amount"): the move failed after its makers' part had paid and delivered, the rest staying on Aster. What is below a millionth stays on Aster, unallocated as `below_minimum`.

## [0.24.3] - 2026-12-15

### Added

- Generated types: `MoveQuote.candidates`, every option a quote's plan ranked under its mode (`MoveCandidate`): LaMarge's makers with the best bridge of what they leave, then each provider's bridge of the whole amount, each with what it is expected to deliver, `value`, `eta_seconds`, `fees` (`MoveCandidateFees`), `unallocated`, its path (`steps`, `MoveStep`) or why the plan cannot take it (`unavailable`, `slow` keeping its figures); the plan's own is `chosen`, with `chosen_because`. Null without a mode, absent from a server before it.

### Fixed

- A run resuming a move already planned logs its warning about another narrowing of the bridge providers only when it names one (`providers`) that differs from the stored one. A run naming none, as a caller leaving the stored narrowing to win does, keeps the stored plan silently; before, it warned on every resumed run.

## [0.24.2] - 2026-12-14

### Added

- Binance-Peg USDC on BSC (`0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d`, 18 decimals) as a Relay wallet token (`RELAY_WALLETS`): a move may deliver to a wallet in it, which only a bridge reaches, as an exchange crediting USDC on BSC takes it. Needs a LaMarge server that accepts it as a wallet endpoint.

## [0.24.1] - 2026-12-14

### Added

- `moveFunds`' `providers` option, and `movePlan`'s and `moveQuery`'s `providers` argument, narrow a move to the bridge providers the caller can carry out for it, among those this SDK carries out (`relay`, `cctp_fast`, `cctp_standard`); omitted, every one, as before. Any other is refused before any request. The quote names the narrowed providers only, in the SDK's order, and the venue origins (`relay_from_aster`, `relay_from_lighter`) only with `relay`; a quote taking another is refused before anything is stored or created. `[]` (`providers=`) leaves the move to LaMarge's makers: the rest is unallocated as `unsupported`, and no bridge is created, a freed LaMarge share included, never through Relay by default. The plan stores the narrowing (`MovePlan.providers`), and a move already planned keeps its stored one whatever a later run names, a warning logged when they differ: a plan stored before narrowings keeps its plan and provider (`relay` for older plans), never refused. A bridge outside the stored narrowing is refused before creation. Without the plan's provider (a passing refusal at plan time), a narrowed move tries each provider its narrowing allows in turn, in the SDK's order, the first under the leg's own `client_bridge_id`, the next as `<leg>.<provider>`: the next only once the last answered `unsupported` at creation, nothing created through it, stored first and never asked again; the rest is unallocated only once every one refused. An un-narrowed plan without a provider still bridges through `relay` alone. A narrowed plan without a provider is stored with the provider `none`, which 0.24, resuming it from a shared store, refuses before any bridge request ("Unsupported bridge provider"; it may still have run LaMarge's part and withdrawn the origin to the wallet, where the funds wait for a newer version) instead of bridging through Relay; this version reads it back as none. Un-narrowed plans are stored as before.

## [0.24.0] - 2026-12-14

Requires a LaMarge server that accepts `mode` and `providers` on move quotes: an earlier one refuses them, and every move quote now sends both. Routes through GMX also need one that accepts `withdraw` on transfers and records their `transferOut`.

### Added

- `moveFunds`' `mode` option, `fast` (the default) or `cheapest`, and `movePlan`'s `mode` argument: the first quote ranks LaMarge's part with a bridge of the rest against one bridge of the whole amount, both valued at what they are expected to deliver, makers first on a tie, `fast` leaving out routes over five minutes. The SDK always sends a mode, `moveQuery`'s included (`fast` when omitted), so a preview shows the plan a run executes; earlier versions, which send none, keep the plan from before modes. The plan keeps the bridge's `provider` (`relay` for a plan stored before); `bridge`'s `provider` creates the bridge with it and refuses one this version cannot check. `moveQuery(terms, mode)`. Every quote names the bridge providers this version carries out (`providers=relay,cctp_fast,cctp_standard`), so a server offering more never plans one it cannot run. A quote's `slow` refusal is lasting: what it leaves is unallocated.
- Bridges through Circle's CCTP V2 (`cctp_fast`, `cctp_standard`): `bridge` and `moveFunds` take a plan's CCTP provider, check the bridge's burn with `checkCctpBurn` (`@lamarge/sdk/protocol`) against the move's own terms and the pins (`CCTP`, `CCTP_DOMAINS`, `CCTP_PROVIDERS`), then approve Circle's TokenMessengerV2 when short and send the rebuilt `depositForBurnWithHook`, fenced and reported as a wallet deposit. The burn leaves the expected USDC for exactly `amount_in`, its fee within the part's floor; into Hyperliquid it mints to Circle's forwarder, the only caller, for the move's recipient; to a wallet it mints to the recipient, never to one of Circle's contracts. `cctpBurnData` and `cctpHookData` build them. A burn is never prompted within 30 s of its bridge's `expires_at`, whose fee may then be short: the bridge is left to expire, or ended unsent once fenced, and the move asks for another. The wallet signs and broadcasts at once, so a burn it signs later is still reported and followed, never replaced: its fee may then be short of Circle's forwarding (`stuck` until Circle mints it). A burn bridge that holds or journals a hash, or whose fence outcome is unknown, is never taken as debiting nothing: a journalled hash is reported before any state is acted on, the part stays counted, and the run ends `MovePending` `bridge` rather than open another, unless the bridge failed as `reverted` holding only the burn it sent, which frees the part. `bridge` readies the wallet (`signer.prepare`, its network) before the fence. `TransactionNotSent`, thrown by a signer whose wallet was never asked, reports the deposit unsent, as a wallet refusal does, and reaches the caller.
- Moves from Aster: every quote also names `relay_from_aster` (`BRIDGE_ORIGINS`), so a server that offers it plans a Relay bridge from Aster through the signer's BSC wallet; earlier versions, naming none, are never planned one. `moveFunds` reads Aster's BSC fee and limit (`getWithdrawalChains`), withdraws the part less that fee to the signer on BSC once, attached to the move and never signed with a higher fee, then bridges what arrived from that wallet with `origin_fee`, the bridge's floor covering the whole part. A fee above the plan's or alone breaking the part's floor (`slippage`), one taking the whole part (`below_minimum`), or a BSC limit short of it (`withdrawal_refused`) withdraws nothing. The deposit waits (`MovePending` `withdrawal`) until the server shows the funds in the wallet, never on Aster's `relayed`, and never where the server reads no BSC. What a refused bridge leaves in the BSC wallet stays there: the move closes with it unallocated as `left_in_wallet`. With no bridge priced in the plan (a passing refusal), nothing is withdrawn: the part stays on Aster, unallocated as `provider_unavailable`. The bridge waits for the withdrawal's own arrival the move shows (`withdrawals[].arrival`: Aster's payout of exactly what it delivers), never for a balance funds already in the wallet could make up; one `unseen` closes the move with the part unallocated as `arrival_unseen`. A payer short of BNB on BSC is refused before anything is withdrawn (`gas_short`, lasting, from the plan or from the server when the withdrawal is recorded). The move is read first: an Aster withdrawal it already shows, another store's included, is followed without preparing or signing anything, and after `withdrawal_recorded` the move only follows the recorded one, never posting again. `arrival_unseen` is the move's reason whatever came before (the payout may still land in the BSC wallet). The withdrawn amount is floored to the eight decimals Aster pays out, what is below them left unallocated as `below_minimum`. `MovePlan.fees` keeps the plan's bridge fees (`origin`: Aster's fee); a plan stored before has none.
- Moves from Lighter: every quote also names `relay_from_lighter`, so a server that offers it plans a Relay bridge from Lighter. `moveFunds` bridges the rest less the plan's Lighter fee straight from the signer's linked account, whose owner Lighter names the signer; `bridge` from Lighter rebuilds the transfer to Relay's pinned account (`RELAY.lighterDepository`, 731033) from the part's terms and LaMarge's pinned key index, its memo the order's id (`bridgeLighterTransfer`), checks it against the bridge's `lighter.message`, signs it once (`personal_sign`, journalled) and submits it as `l1_signature`; the order must refund on Lighter only to the signer's account (`BridgeExpectation.payerAccount`). Lighter's fee is always sent (`origin_fee`, 0 included), so a fee changed since the plan is refused (`slippage`), never taken; above 1 USDC it is refused before any request. Without a priced fee, nothing is sent (`provider_unavailable`).
- `withdraw`'s `max_fee`, on an Aster withdrawal to the signer: one prepared with a higher fee is never signed.
- `bridge`'s `origin_fee` (`BridgeInput`), with `from_wallet` from a venue origin: what that venue's withdrawal to the wallet cost on top of `amount_in`; the order's floor must cover both, and the bridge must name the same fee. `bridgeExpectation`'s `originFee`. Funds a venue's withdrawal brings to the wallet are never deposited where the server reads no node of its chain (`MovePending` `withdrawal`).
- Generated types: `MoveQuote`'s `mode`, `amount_out`, `eta_seconds` and `modes`, `lamarge.eta_seconds`, `BridgeQuote.fees`, `BridgeRequest.provider`, `BridgeRequest.origin_fee`, `Bridge.failure`, `Bridge.origin_fee`, `Bridge.lighter`, `MovePart.arrival` (`WithdrawalArrival`), `gas_short` among `bridge_unavailable`'s reasons, `TransferInput.withdraw`, `TransferIntent`'s `withdraw`, `transfer_out_hash`, `transfer_out`, `cancel_reason` and `left_in_wallet`, and the `reportTransferOut` operation; `signBridge` takes `l1_signature`.
- `TransferPending`'s `transfer_out_unknown` reason: a stopover's journalled `transferOut` that Arbitrum never knew, nor a replacement of it (`unknown_transaction`), stops the run, shown as the transfer's `transfer_out`, and is never sent again by itself. LaMarge looks for its replacement through the blocks since the transfer was created first. If the wallet replaced it, report the replacement; if the wallet shows it dropped, delete the store's `transferOutKey(id)` and run again.

### Fixed

- A route's continuation from a GMX stopover pays from the GMX Account the first take delivered into, no longer from the wallet's own USDC, a GMX bot's free margin for new positions and top-ups, and no longer leaves the delivery there: `route` (and `moveFunds` through it) creates it with `withdraw: "whole"`, sends one `transferOut` of its whole amount whatever the wallet holds, records it (`reportTransferOut`, again while it is not final) and takes only once the plan withdraws nothing more. A route a grouped route kept in escrow still pays from the available balance. A direct transfer or move from GMX sends nothing new and pays from the wallet margin first, as before. `checkFundingPlan` refuses, for a continuation with `withdraw`, a plan withdrawing less than `amount_in` before its `transferOut` is recorded, or anything after. A continuation an earlier version created, without `withdraw`, keeps the plan it had. A run resumed after the `transferOut` (a restart, a failed report, an arrival timeout) reports the journalled hash before reading the plan, which an emptied GMX Account would refuse; a journalled one is never sent again, unless LaMarge answers that it reverted (`reason` `reverted`). A stopover's replacement (`retry:<id>`) whose original recorded its `transferOut` is taken from what it brought, its funded marker lost or not.
- A stopover's continuation dismissed while it paid from a recorded `transferOut` is followed by `route` with a successor on its terms (`renew:<id>`) that takes from what that transferOut brought, never asking the GMX Account again; once LaMarge left those funds in the wallet (`left_in_wallet`), nothing follows them. A replacement or successor is followed back to its `transferOut` only through ids in their UUID form, in the same route: a continuation named `retry:<route id>.2` follows nothing. A journalled `transferOut` answered as reverted is forgotten only while the journal still holds that hash.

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

[Unreleased]: https://github.com/snowbl-capital/lamarge-sdk-ts/compare/v0.24.2...HEAD
[0.24.2]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.24.2
[0.22.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.22.0
[0.21.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.21.0
[0.20.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.20.0
[0.19.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/v0.19.0
[0.18.0]: https://github.com/snowbl-capital/lamarge-sdk-ts/releases/tag/sdk-v0.18.0
