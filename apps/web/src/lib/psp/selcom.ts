/**
 * Selcom PSP Client
 * Card payment integration for nTZS deposits via Selcom's Card Checkout API
 *
 * Docs: https://developerdocs.selcom.net/
 * Flow: Create order → redirect user to Selcom's hosted checkout → receive webhook on completion
 */

import crypto from 'crypto'

const SELCOM_BASE_URL = process.env.SELCOM_BASE_URL || 'https://apigwtest.selcom.net'
const SELCOM_API_KEY = process.env.SELCOM_API_KEY || ''
const SELCOM_API_SECRET = process.env.SELCOM_API_SECRET || ''

export interface SelcomCardCheckoutRequest {
  /** Unique order reference (deposit ID) */
  order_id: string
  /** Amount in TZS (integer, no decimals) */
  amount: number
  /** Currency – always TZS for nTZS */
  currency: string
  /** Buyer display name */
  buyer_name: string
  /** Buyer email */
  buyer_email: string
  /** URL Selcom redirects to on success */
  redirect_url: string
  /** URL Selcom redirects to on cancel / failure */
  cancel_url: string
  /** URL Selcom POSTs the final payment result to */
  webhook_url: string
  /** Short description shown on checkout page */
  order_info?: string
}

export interface SelcomCardCheckoutResponse {
  resultcode: string
  result: 'SUCCESS' | 'FAIL'
  message: string
  data?: {
    /** URL the client should be redirected to for card entry */
    payment_token: string
    payment_gateway_url: string
  }
}

export interface SelcomWebhookPayload {
  order_id: string
  transid: string
  reference: string
  result: 'SUCCESS' | 'FAIL' | 'PENDING'
  resultcode: string
  message: string
  utilityref?: string
  channel?: string
  amount?: string
  msisdn?: string
}

/** Build the Authorization and Digest headers required by Selcom's API */
function buildSelcomHeaders(body: Record<string, unknown>): Record<string, string> {
  const timestamp = new Date().toISOString()
  const bodyStr = JSON.stringify(body)

  // HMAC-SHA256 signature: timestamp + body
  const signaturePayload = timestamp + bodyStr
  const signature = crypto
    .createHmac('sha256', SELCOM_API_SECRET)
    .update(signaturePayload)
    .digest('base64')

  return {
    'Content-Type': 'application/json',
    'Authorization': `SELCOM ${SELCOM_API_KEY}:${signature}`,
    'Digest-Value': Buffer.from(bodyStr).toString('base64'),
    'Digest-Algorithm': 'SHA-256',
    'Signed-Fields': 'timestamp,body',
    'Timestamp': timestamp,
  }
}

/**
 * Create a Selcom card checkout session.
 * Returns the payment_gateway_url to redirect the user to.
 */
export async function createSelcomCardCheckout(
  request: SelcomCardCheckoutRequest
): Promise<SelcomCardCheckoutResponse> {
  if (!SELCOM_API_KEY || !SELCOM_API_SECRET) {
    throw new Error('SELCOM_API_KEY and SELCOM_API_SECRET must be configured')
  }

  const body = {
    order_id: request.order_id,
    amount: String(request.amount),
    currency: request.currency,
    buyer_name: request.buyer_name,
    buyer_email: request.buyer_email,
    redirect_url: request.redirect_url,
    cancel_url: request.cancel_url,
    webhook_url: request.webhook_url,
    order_info: request.order_info ?? `nTZS deposit ${request.order_id}`,
    payment_methods: 'ALL', // allow card + digital wallets
    no_of_items: 1,
  }

  const headers = buildSelcomHeaders(body)

  const response = await fetch(`${SELCOM_BASE_URL}/v1/checkout/create-order-minimal`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Selcom API error: ${response.status} - ${text}`)
  }

  return response.json() as Promise<SelcomCardCheckoutResponse>
}

/**
 * Verify a Selcom webhook by checking the HMAC signature header.
 */
export function verifySelcomWebhook(
  signature: string | null,
  timestamp: string | null,
  rawBody: string
): boolean {
  if (!SELCOM_API_SECRET || !signature || !timestamp) return false

  const expected = crypto
    .createHmac('sha256', SELCOM_API_SECRET)
    .update(timestamp + rawBody)
    .digest('base64')

  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
}
