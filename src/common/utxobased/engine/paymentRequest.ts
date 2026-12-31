import {
  EdgeFetchFunction,
  EdgePaymentProtocolInfo,
  EdgeSpendTarget
} from 'edge-core-js/types'
import parse from 'url-parse'

import { sanitizeErrorUris } from '../../../util/sanitizeServerUri'

interface BitPayOutput {
  amount: number
  address: string
}

interface getSpendTargetsReturn {
  nativeAmount: number
  spendTargets: EdgeSpendTarget[]
}

/** For errors from `fetch`, not for what the payment server answers. */
const makeRethrow = (uri: string) => (error: unknown): never => {
  throw sanitizeErrorUris(error, uri)
}

export function getSpendTargets(
  outputs: BitPayOutput[]
): getSpendTargetsReturn {
  let nativeAmount = 0
  const spendTargets: EdgeSpendTarget[] = []
  for (const output of outputs) {
    nativeAmount += output.amount
    spendTargets.push({
      publicAddress: output.address,
      nativeAmount: `${output.amount}`
    })
  }
  return { nativeAmount, spendTargets }
}

export async function getPaymentDetails(
  paymentProtocolURL: string,
  currencyCode: string,
  fetch: EdgeFetchFunction
): Promise<EdgePaymentProtocolInfo> {
  const rethrow = makeRethrow(paymentProtocolURL)
  const headers = {
    Accept: 'application/payment-request',
    'x-currency': currencyCode
  }
  const result = await fetch(paymentProtocolURL, { headers }).catch(rethrow)
  if (result.status !== 200) {
    const error = await result.text().catch(rethrow)
    throw new Error(error)
  }
  const paymentRequest = await result.json().catch(rethrow)
  const {
    outputs,
    memo,
    paymentUrl,
    paymentId,
    requiredFeeRate
  } = paymentRequest

  const { nativeAmount, spendTargets } = getSpendTargets(outputs)
  const domain = parse(paymentUrl, {}).hostname

  const edgePaymentProtocolInfo: EdgePaymentProtocolInfo = {
    nativeAmount: `${nativeAmount}`,
    merchant: `{ ${JSON.stringify(paymentId)}, ${JSON.stringify(
      requiredFeeRate
    )} }`,
    memo,
    domain,
    spendTargets
  }

  return edgePaymentProtocolInfo
}

interface CreatePaymentReturn {
  currency: string
  transactions: string[]
}

export function createPayment(
  tx: string,
  currencyCode: string
): CreatePaymentReturn {
  return { currency: currencyCode, transactions: [tx] }
}

export async function sendPayment(
  fetch: EdgeFetchFunction,
  paymentUrl: string,
  payment: unknown
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const rethrow = makeRethrow(paymentUrl)
  const headers = { 'Content-Type': 'application/payment' }
  const result = await fetch(paymentUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payment)
  }).catch(rethrow)
  if (result.status !== 200) {
    const error = await result.text().catch(rethrow)
    throw new Error(error)
  }
  const paymentACK = await result.json().catch(rethrow)
  return paymentACK
}
