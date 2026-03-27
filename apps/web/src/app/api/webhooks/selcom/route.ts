/**
 * Selcom card payment webhook handler
 * Receives payment completion/failure events for card deposits.
 */

import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'

import { getDb } from '@/lib/db'
import { type SelcomWebhookPayload, verifySelcomWebhook } from '@/lib/psp/selcom'
import { depositRequests } from '@ntzs/db'

const SAFE_MINT_THRESHOLD_TZS = 9000

export async function POST(request: NextRequest) {
  const rawBody = await request.text()
  console.log('[Selcom Webhook] Raw body:', rawBody)

  const signature = request.headers.get('x-selcom-signature')
  const timestamp = request.headers.get('x-timestamp')

  if (!verifySelcomWebhook(signature, timestamp, rawBody)) {
    console.warn('[Selcom Webhook] Signature verification failed')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let payload: SelcomWebhookPayload
  try {
    payload = JSON.parse(rawBody)
  } catch {
    console.error('[Selcom Webhook] Invalid JSON')
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { order_id, result, transid, reference, channel } = payload

  if (!order_id || !result) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
  }

  console.log(`[Selcom Webhook] order_id=${order_id} result=${result} transid=${transid}`)

  if (result !== 'SUCCESS') {
    return NextResponse.json({ status: 'acknowledged', result })
  }

  const { db } = getDb()

  const [deposit] = await db
    .select()
    .from(depositRequests)
    .where(and(eq(depositRequests.id, order_id), eq(depositRequests.status, 'submitted')))
    .limit(1)

  if (!deposit) {
    console.warn(`[Selcom Webhook] Deposit not found or already processed: ${order_id}`)
    return NextResponse.json({ status: 'ignored', reason: 'not_found_or_processed' })
  }

  const newStatus = deposit.amountTzs >= SAFE_MINT_THRESHOLD_TZS ? 'mint_requires_safe' : 'mint_pending'

  await db
    .update(depositRequests)
    .set({
      status: newStatus,
      pspReference: transid || reference,
      pspChannel: channel ?? 'CARD',
      fiatConfirmedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(depositRequests.id, order_id))

  console.log(`[Selcom Webhook] Deposit ${order_id} updated to ${newStatus}`)

  return NextResponse.json({ status: 'success', order_id })
}

export async function GET() {
  return NextResponse.json({ status: 'ok', service: 'selcom-webhook' })
}
