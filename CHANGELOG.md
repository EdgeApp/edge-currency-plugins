# edge-currency-plugins

## Unreleased

- changed: Store wallet addresses, UTXOs and transactions in the core's transaction database
- changed: Import existing wallet files into the database on first start
- changed: Require edge-core-js 2.57.0 or later
- deprecated: Unused `memletConfig` option of `makePluginIo`
- fixed: An interrupted send or fee bump no longer loses UTXOs
- fixed: Address sync no longer overwrites a newer balance with an older one
- fixed: Child-pays-for-parent spends find the outputs of the parent
- fixed: Saving a send no longer fails when the wallet pauses before its first sync ends
- fixed: A wallet that pauses during its sync no longer reports that sync as complete
- fixed: Speeding up a send no longer counts the change of the send it replaces, and frees the coins that only the replaced send spent
- fixed: Speeding up a send also drops every later send that spends from it, and never spends the coins of one
- fixed: A server's answer from before a send no longer brings back the coins it spent, or a send that it replaced
- fixed: A send that confirms before it is saved keeps its block height, and a fee bump saved after that no longer marks it as dropped
- fixed: When a transaction confirms, any unconfirmed one that spends the same coins is dropped, such as a fee bump that lost to its original
- changed: The engine holds the keys of a sweep itself until the sweep is saved
- security: Keep the wallet's addresses out of the log

## 3.18.1 (2026-12-26)

- added: Mason workflow that packs a commit of this package, so the app can be tested with it before a release. The published library behaves the same.

## 3.18.0 (2026-11-16)

- added: `accelerate` returns `spendTargets` naming the recipients of the replacement transaction.
- fixed: Unconfirmed spends are checked for the wallet's own signatures before they are recorded during sync or offered for RBF acceleration.
- fixed: RBF acceleration re-uses the largest input of the replaced transaction, where it could pick a smaller one before.

## 3.17.0 (2026-10-29)

- added: Broadcast transactions through Electrum (`electrumws(s):`) servers with `blockchain.transaction.broadcast`, alongside the Blockbook servers that already receive them.
- added: Track the block height through Electrum servers with `blockchain.headers.subscribe`, and confirm unconfirmed transactions on each new block from the history of a script they pay.
- added: Fetch transactions through Electrum servers with `blockchain.transaction.get`, so legacy (bip44 and bip32) wallets can sync their UTXOs.
- added: eCash (ECX) mainnet and betanet plugins, which set the network's magic nLockTime on every transaction as replay protection against Bitcoin.
- added: Bitcoin wallets can be split into eCash (ECX) wallets.
- fixed: Electrum connections closing after every `server.ping`, because Fulcrum rejects the object the params were sent as.
- fixed: Electrum request failures stalling the wallet sync. A failed request now reaches the task that made it, which retries, and a task Electrum cannot answer fails instead of receiving the previous task's response.
- fixed: Missing transaction history in wallets that also connect to an Electrum server, which only reports how many transactions an address has. Address histories now come from a connected Blockbook server whenever there is one.
- fixed: Requests a sync task made after a failed or timed-out request never being sent, which left the rest of that task's work, such as other transactions' confirmation checks, undone until the next block.

## 3.16.0 (2026-10-09)

- changed: Share each server's health probe between every wallet of the same currency. Probes of one server less than ten seconds apart now share a single REST request, so N wallets connected to the same Edge Blockbook cost one probe per keepalive interval rather than N.
- changed: Keep an out-of-sync server connected while it is the wallet's only usable connection, and drop it as soon as another server is connected and not known to be behind.
- changed: Quarantine a server dropped for being out of sync for five minutes so the connection refill does not reconnect to it while its score is still high. The quarantine is shared by every wallet of the same currency and is listed in `dumpData`. While one is in force and a wallet is short of connections, the refill keeps retrying so the server is picked up again once the quarantine expires.
- changed: Probe Edge Blockbook servers over REST for `inSync` once the socket connects and on every keepalive, and disconnect a server whose indexer reports it is behind its backend. Only Edge's own servers have an HTTP twin to probe; third-party sockets are never probed, and a probe that fails or times out is treated as unknown rather than unhealthy.
- fixed: Re-query every subscribed address after a server is dropped for being out of sync. The surviving connection previously only received new pushes, so blocks the stale server had not indexed were never fetched and the balance stayed short.
- fixed: UTXO wallets failing to load with a "Missing data-layer address" error after an interrupted save

## 3.15.0 (2026-10-02)

- added: `bip322` value for the `signMessage` `signatureFormat` option, producing BIP-322 simple signatures

## 3.14.0 (2026-10-01)

- changed: Fetch Bitcoin fee rates from mempool.space's `/fees/precise` endpoint and keep the fractional rates it returns. The fee presets previously rounded to a whole sat/vB and were raised to a hardcoded floor of 2 sat/vB, which is 20x Bitcoin Core's current `minrelaytxfee` default of 0.1 sat/vB. `calcMinerFeePerByte` also rounded every preset to an integer, which turned a sub-1 rate into `0` and failed the send outright.
- fixed: Keep the fractional fee rate on accelerated (RBF) transactions. Doubling the replaced transaction's rate ran through `Math.round`, so any rate under 0.25 sat/vB doubled to zero, and the picker accepts zero as valid. The doubled rate now rounds up to three decimal places instead.
- fixed: Honor fractional custom fee rates. A 1.8 sat/vB custom fee was truncated to 1 sat/vB in `makeSpend`, so any digits after the decimal point were silently dropped. The UTXO picker now carries the fractional rate through and rounds each satoshi amount it derives up to a whole satoshi.
- fixed: Add the NowNodes blockbook websocket server to eCash (XEC) so wallets can sync and send when the primary `blockbook.fabien.cash` server is unavailable.
- fixed: Replace defunct PIVX explorer (zkbitcoin.com) with explorer.duddino.com and remove zkbitcoin.com from the PIVX blockbook servers

## 3.13.0 (2026-09-14)

- changed: BTC and LTC explorer links now point to mempool.space and litecoinspace.org instead of Blockchair
- changed: `broadcastTx` now sends to every cached Blockbook socket and every Edge Blockbook HTTP server at once, then to the NOWNodes HTTP servers two seconds later or as soon as that first wave has failed, resolving on the first success and rejecting only when all attempts fail or time out (30 seconds per attempt, matching the socket layer). Previously the HTTP fallback ran only when no socket reported itself connected, so one unresponsive socket could fail the whole broadcast without any HTTP attempt.
- fixed: Stop sending the NOWNodes API key to Edge's own Blockbook HTTP servers. They are now configured as plain `blockbook` servers, which are also used when no NOWNodes key is configured.

## 3.12.0 (2026-08-05)

- added: `signatureFormat` option on `signMessage`, accepting `electrum` (the default) or `bip137`. Existing callers keep the legacy Electrum header byte; BIP137 is opt-in.
- changed: `signMessage` throws a named `AddressNotOwnedError` when the wallet cannot sign for the requested address, so callers no longer match on error message text.
- fixed: Correct the `messagePrefix` magic strings for 14 coins so signed messages verify against each chain's own node. Affects dash, pivx, qtum, ravencoin, smartcash, uniformfiscalobject, ecash, zcoin, litecoin, dogecoin, digibyte, feathercoin, bitcoingold and bitcoingoldtestnet.
- fixed: Encode BIP137 message signatures with the correct header byte for SegWit addresses (bip49 nested SegWit and bip84 native SegWit) and with each coin's own message prefix, so signatures verify on BIP137-compliant platforms across all UTXO currencies.

## 3.11.0 (2026-07-13)

- added: Support the `<code>-wif:` protohandler prefix (e.g. `bch-wif:`) in `parseUri` so CashStamps private keys can be swept.
- changed: Convert the build tooling from Yarn to npm.
- changed: Replace git dependencies (ecpair, groestl-hash-js, bs58grscheck) with @edge.app-scoped npm packages so installs no longer require git/SSH access.
- security: Upgrade dependencies per Socket security recommendations.
## 3.10.0 (2026-06-13)


## 3.9.0 (2026-03-10)

- changed: Enhanced `dumpData()` to include server lists by provenance (info-server, custom) with URI sanitization

## 3.8.11 (2026-02-03)

- changed: CORS headers included in `webpack.config.js` for local development

## 3.8.10 (2025-12-19)

- fixed: Use HTTP fallback for transaction broadcast when WebSocket connections are unavailable

## 3.8.9 (2025-12-04)

- fixed: Change PIVX blockbook server list.

## 3.8.8 (2025-11-06)

- fixed: Fix failed transaction processing for FIRO transactions with SparkSpend inputs.

## 3.8.7 (2025-11-05)

- fixed: Added retry delay to fix dropped transaction thrashing.

## 3.8.6 (2025-10-13)

- fixed: (QTUM) Explorer URLs

## 3.8.5 (2025-09-09)

- added: Add optional `memoIndex` to otherParams to force output index of OP_RETURN

## 3.8.4 (2025-08-20)

- changed: Update blockbook servers
- changed: Require the environment to support es2015 & `async` functions.
- fixed: Avoid deprecated Gradle syntax.

## 3.8.3 (2025-07-14)

- added: Added Edge blockbook servers to DASH, LTC, and PIVX.
- fixed: Crash when running under NodeJS due to missing memletConfig

## 3.8.2 (2025-06-09)

- changed: Remove NOWNodes blockbook connection for Firo.

## 3.8.1 (2025-06-02)

- changed: Added cashaddr prefixes to ecash.
- changed: Added ecash to bitcoincash forks.

## 3.8.0 (2025-05-19)

- added: Added eCash.

## 3.7.0 (2025-04-15)

- added: Added PIVX.
- changed: Replace asmjs secp256k1 library with bigint compatible version

## 3.6.1 (2025-04-07)

- fixed: (QTUM) Populate `blockbookServers`

## 3.6.0 (2025-04-07)

- added: Add Bitcoin Testnet4 plugin

## 3.5.4 (2025-03-26)

- changed: Change Ravencoin explorer.

## 3.5.3-1 (2025-02-26)

- fixed: Re-publish to hopefully fix malformed 3.5.3 package.

## 3.5.3 (2025-02-26)

- fixed: Update vin cleaner match blockbook spec with safe defaults

## 3.5.2 (2025-02-04)

- fixed: Update the last-seen checkpoint when the sync finishes, even if we haven't seen any new transactions.

## 3.5.1 (2025-01-22)

- changed: Remove Blockbook servers from persisted internal servers list when updating this list from payload/default servers.
- fixed: Remove blockbook.firo.org Blockbook server form default Blockbook server list.

## 3.5.0 (2025-01-15)

- added: Implement `updateInfoPayload` for `EdgeCurrencyEngine` to get currency info updates from info-server.
- changed: Implement new Seen Tx Checkpoint API for all currencies.
- fixed: Fixed cleaner failure for getInfo Blockbook request.

## 3.4.5 (2024-12-12)

- added: Edge servers added to blockbook server list for BTC, BCH, DOGE, FIRO, and LTC.

## 3.4.4 (2024-11-08)

- fixed: Improper handling of WebSocket message processing errors, causing sync-halting.
- fixed: Add support for processing coinbase inputs on block reward transactions.

## 3.4.3 (2024-10-15)

- fixed: Re-publish to NPM with missing files included.

## 3.4.2 (2024-10-11)

- removed: Removed unreliable bitcoincash `xpubExplorer` link

## 3.4.1 (2024-10-10)

- fixed: Change DOGE minimum relay fee to 0.01 DOGE/kB.

## 3.4.0 (2024-09-24)

- changed: No longer allow for the custom server list to be empty; fallback to default servers if no custom servers are provided.

## 3.3.2 (2024-09-09)

- fixed: Fix incorrect `EdgeTransaction.nativeAmount` returned by `EdgeCurrencyEngine.sweepPrivateKey`

## 3.3.1 (2024-08-20)

- fixed: Update NowNodes URL's for DASH, GRS, and FIRO.

## 3.3.0 (2024-08-20)

- added: Support for blockbook server connections with "%{key-name}" key parameters
- fixed: Ensure server scoring is done on all server tasks
- changed: Refactor pickNextTask to implement generators to replace Deferred promises
- changed: Rename `initOption` nowNodeApiKey -> nowNodesApiKey

## 3.2.1 (2024-07-19)

- fixed: Bug causing default currency info server list to overwrite user's customer servers
- fixed: Unnecessary reconnect to Blockbook servers during ever call to engine's `changeUserSettings`

## 3.2.0 (2024-06-17)

- added: Support for splitting LTC->BTC

## 3.1.0 (2024-06-11)

- changed: Use new `enableRbf` field on `EdgeSpendInfo`
- changed: Deprecated `enableRbf` in `EdgeSpendInfo['otherParams']`

## 3.0.2 (2024-06-03)

- fixed: Check transaction input sequence values for RBF transaction acceleration.

## 3.0.1 (2024-05-29)

- changed: Changed webpack dev server port to 8084 to resolve conflict with metro's 8081 usage.

## 3.0.0 (2024-05-14)

- added: Added blockbook-nownode server configs to BTC, BCH, DASH, DGB, GRS, LTC, and FIRO
- added: Support for ElectrumX server WebSocket connections under 'electrumws(s):' protocol scheme.
- added: Query for UTXO data from ElectrumX servers (sans transaction data).
- added: `memletConfig` option to new `makePluginIo` API to config memlet memory usage.
- changed: Plugin package now builds itself into a react-native module using webpack (see README for installation guide).
- changed: Upgrade edge-core-js dependency to v2

## 2.6.2 (2024-04-24)

- changed: Reorganize `currencyInfo`.

## 2.6.1 (2024-04-22)

- fixed: Missing `scriptPubkeyByPath` processor data from wallet data dump returned by `dumpData`
- fixed: Prevent wallet processor data corruption ("Missing processor address" error)

## 2.6.0 (2024-04-09)

- added: New fallback server engine info, starting with NOWNodes blockbook servers

## 2.5.4 (2024-01-26)

- fixed: Check for NaN target totals in `subtractFee` style transactions
- removed: Disable `accelerate` for bip44 wallets

## 2.5.3 (2024-01-24)

- changed: Add insufficient funds check `subtractFee` style transactions

## 2.5.2 (2024-01-23)

- removed: Disable `accelerate` for bip32 (Airbitz) wallets

## 2.5.1 (2023-11-10)

- changed: Disabled RBF for Litecoin
- fixed: Respect `canReplaceByFee` flag from currency info in engine `accelerate` function

## 2.5.0 (2023-10-31)

- added: `accelerate` method to `UtxoEngine` for RBF support.
- fixed: Incorrect handling of `vout` for Blockbook transactions
- fixed: Incorrectly populating `ourReceiveAddress` for new transactions from `makeSpend`

## 2.4.1 (2023-10-27)

- fixed: Bug with new `maximumFeeRate` entry in `FeeInfo` not applying due to disk/info-server overwriting the field.

## 2.4.0 (2023-10-23)

- changed: Re-enabled maximum fee rate checks from AltcoinJS.
- added: Configurable `maximumFeeRate` field for currency info's `EngineInfo` to change from default 5000 sats-per-vbyte

## v2.3.0 (2023-09-29)

- removed: BSV from BCH's split options

## v2.2.1 (2023-09-15)

- added: Dynamic fudge factors for UTXO fees

## v2.2.0 (2023-09-12)

- added: Support the latest core memo API's.

## v2.1.1 (2023-09-15)

- added: Dynamic fudge factors for UTXO fees

## v2.1.0 (2023-08-02)

- Changed: Upgraded AltcoinJS to first published version based on BitcoinJS v6.1.3
- Added: Support for pay-to-taproot address support (P2TR) for Bitcoin wallets.

## v2.0.4 (2023-07-17)

- Fixed: Race condition during re-sync causing impartial processor data ("Missing processor address" bug)

## v2.0.3 (2023-06-22)

- Fixed: Throw DustSpendError instead of obscure blockbook error message for dust spend transaction broadcasts.

## v2.0.2 (2023-04-10)

- Query `networkFees` endpoint with pluginId instead of currencyCode

## v2.0.1 (2023-04-04)

- fixed: Bug with signMessage cleaning of `EdgeSignMessageOptions['otherParams']`

## v2.0.0 (2023-3-28)

- changed: Upgrade security access to private keys in EdgeWalletInfo
- changed: Add signMessage API to replace signMessageBase64 in otherMethods

## v1.3.7 (2023-3-23)

- Improve log detail in order to better troubleshoot spending issues.

## v1.3.6 (2023-1-18)

- Fixed: Reduce the KEEP_ALIVE_MS blockbook server heartbeat time

## v1.3.5 (2023-1-6)

- Fixed: Incorrect types path in package.json

## v1.3.4 (2023-1-6)

- Added: Support bech32 addresses as `segwitAddress` for `EdgeFreshAddress`
- Added: RBF flags for Bitcoin and Litecoin

## v1.3.3 (2022-12-21)

- fix: Upgrade dependencies to fix vulnerabilities and some data-layer issues.

## v1.3.2 (2022-12-16)

- fix: Report the correct balance for old Airbitz-created addresses.

## v1.3.1 (2022-11-29)

- fix: Enable and fix BCH to BSV splitting

## v1.3.0 (2022-11-28)

- add: forceIndex option to getReceiveAddress to get specific derivation index
- add: Return balance of address with getReceiveAddress
- add: utxoSourceAddress option to makeSpend to only use UTXOs from a specific address
- add: forceChangeAddress option to makeSpend to force change to go to specific address

## v1.2.3 (2022-10-31)

- Rewrite wallet balance update algorithm
- Change ADDRESS_BALANCE_CHANGED event to take an array of balances
- Emit address balance update event after initializing addresses
- Add metadataState to dumpData

## v1.2.2 (2022-10-14)

- Dash: Add InstantSend detection

## v1.2.1 (2022-09-19)

- Fix: Correctly import uncompressed WIFs

## v1.2.0 (2022-09-02)

- Add: outputSort param for makeSpend to allow for sorting outputs

## v1.1.6 (2022-08-26)

- Fix: Broken processing of Taproot addresses in the inputs of receiving transactions

## v1.1.5 (2022-08-22)

- Fix: Broken max-spend caused by support for memos in OP_RETURN

## v1.1.4 (2022-08-19)

- Fix: Always delete a UTXO that's missing from the network
- Add: Extra logging for failed makeSpend caused by altcoin-js

## v1.1.3 (2022-08-04)

- Add support for adding an OP_RETURN output

## v1.1.2 (2022-07-26)

- Fix: Upgrade edge-sync-client to include patch

## v1.1.1 (2022-07-12)

- Fix: Add feathercoin blockbook server
- Fix: Engine crashs on fetching server list network failure
- Fix: Spend issues caused by not saving UTXOs locally without needing a network event

## v1.1.0 (2022-06-29)

- Change: Computes the sat/vByte used for a given transaction, and adds feeRateUsed object to the EdgeTransaction output.

## v1.0.0 (2022-06-22)

- Fix: Fix a logic error in UtxoEngineState.processUtxos
- Change: Disable BCH to BSV splitting for now
- Change: Add detailed logs for Socket errors caused by cleaner

## v1.0.0-rc.6 (2022-06-21)

- Fix: Fee rounding errors for some spending cases (particularly sweek keys for segwit wallets)
- Change: Use WhatsOnChain.com as the block explorer URLs for BSV

## v1.0.0-rc.5 (2022-06-21)

- Fix: Insufficient funds error for edge case (max spend on a zero-balance wallet)

## v1.0.0-rc.4 (2022-06-20)

- Fix: Avoid redundant ADDRESSES_CHECKED events after initial sync

## v1.0.0-rc.3 (2022-06-20)

- Fix: Balance bug after sending transactions

## v1.0.0-rc.2 (2022-06-17)

- Fix: Improve connection states and fix reconnection bugs caused when connections are unreliable
- Fix: Improve BSV address format support for addresses coming from networks
