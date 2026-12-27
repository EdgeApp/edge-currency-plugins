import { EdgeCurrencyEngineCallbacks, EdgeLog } from 'edge-core-js/types'

export const noOp = (..._args: any[]): void => undefined

export const noOpCallbacks: EdgeCurrencyEngineCallbacks = {
  onAddressChanged: noOp,
  onAddressesChecked: noOp,
  onBalanceChanged: noOp,
  onBlockHeightChanged: noOp,
  onNewTokens: noOp,
  onSeenTxCheckpoint: noOp,
  onStakingStatusChanged: noOp,
  onTokenBalanceChanged: noOp,
  onTransactions: noOp,
  onTransactionsChanged: noOp,
  onTxidsChanged: noOp,
  onUnactivatedTokenIdsChanged: noOp,
  onWcNewContractCall: noOp
}

export const testLog: EdgeLog = Object.assign((): void => undefined, {
  breadcrumb: noOp,
  crash: noOp,
  error: noOp,
  warn: noOp
})
