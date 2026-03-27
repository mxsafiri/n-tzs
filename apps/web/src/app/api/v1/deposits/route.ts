/**
 * POST /api/v1/deposits
 *
 * WaaS (Wallet-as-a-Service) deposit endpoint for partner integrations.
 * Supports two payment methods:
 *   - "card"  → Selcom card checkout (redirect flow, NO phone required)
 *   - "mpesa" → ZenoPay mobile money (phone required)
 *
 * Authentication: Bearer token via WAAS_API_KEY env var.
 */

import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'

import { getDb } from '@/lib/db'
import { depositRequests, kycCases, wallets, banks, users } from '@ntzs/db'
import {
  createZenoPayPayment,
  formatTanzanianPhone,
  isValidTanzanianMobileNumber,
} from '@/lib/psp/zenopay'
import { createSelcomCardCheckout } from '@/lib/psp/selcom'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
const WAAS_API_KEY = process.env.WAAS_API_KEY || ''

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function authenticate(request: NextRequest): boolean {
  if (!WAAS_API_KEY) {
    // If no key is configured, reject all requests to avoid accidental open access
    return false
  }
  const auth = request.headers.get('Authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  return token === WAAS_API_KEY
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isValidUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest) {
  if (!authenticate(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { userId, amountTzs: amountRaw, paymentMethod, phoneNumber, redirectUrl, cancelUrl } = body

  // --- Required field validation ---

  if (typeof userId !== 'string' || !userId) {
    return NextResponse.json({ error: 'userId is required' }, { status: 400 })
  }

  const amountTzs = Number(amountRaw)
  if (!Number.isFinite(amountTzs) || amountTzs <= 0) {
    return NextResponse.json({ error: 'amountTzs must be a positive number' }, { status: 400 })
  }

  if (paymentMethod !== 'card' && paymentMethod !== 'mpesa') {
    return NextResponse.json(
      { error: 'paymentMethod must be "card" or "mpesa"' },
      { status: 400 }
    )
  }

  // --- Payment-method-specific validation ---

  if (paymentMethod === 'card') {
    // Card payments use a redirect flow – phone is NOT required or validated
    if (!isValidUrl(redirectUrl)) {
      return NextResponse.json(
        { error: 'redirectUrl is required and must be a valid URL for card payments' },
        { status: 400 }
      )
    }
    if (!isValidUrl(cancelUrl)) {
      return NextResponse.json(
        { error: 'cancelUrl is required and must be a valid URL for card payments' },
        { status: 400 }
      )
    }
  }

  if (paymentMethod === 'mpesa') {
    if (typeof phoneNumber !== 'string' || !phoneNumber) {
      return NextResponse.json(
        { error: 'phoneNumber is required for mpesa payments' },
        { status: 400 }
      )
    }
    if (!isValidTanzanianMobileNumber(phoneNumber)) {
      return NextResponse.json(
        {
          error:
            'phoneNumber must be a valid Tanzanian mobile money number (e.g. 0712345678 or +255712345678)',
        },
        { status: 400 }
      )
    }
  }

  // --- Database lookups ---

  const { db } = getDb()

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) })
  if (!user) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 })
  }

  const wallet = await db.query.wallets.findFirst({
    where: and(eq(wallets.userId, userId), eq(wallets.chain, 'base')),
  })
  if (!wallet) {
    return NextResponse.json(
      { error: 'No Base wallet found for this user. Please complete wallet setup first.' },
      { status: 422 }
    )
  }

  const approvedKyc = await db
    .select({ id: kycCases.id })
    .from(kycCases)
    .where(and(eq(kycCases.userId, userId), eq(kycCases.status, 'approved')))
    .limit(1)
  if (!approvedKyc.length) {
    return NextResponse.json(
      { error: 'User KYC is not approved. Please complete identity verification first.' },
      { status: 422 }
    )
  }

  // Resolve the default (first active) bank
  const bank = await db.query.banks.findFirst({ where: eq(banks.status, 'active') })
  if (!bank) {
    return NextResponse.json({ error: 'No active bank configured' }, { status: 503 })
  }

  // --- Create deposit record ---

  const idempotencyKey = crypto.randomUUID()
  const amount = Math.trunc(amountTzs)

  const [deposit] = await db
    .insert(depositRequests)
    .values({
      userId,
      bankId: bank.id,
      walletId: wallet.id,
      chain: wallet.chain,
      amountTzs: amount,
      idempotencyKey,
      status: 'submitted',
      paymentProvider: paymentMethod === 'card' ? 'selcom' : 'zenopay',
      buyerPhone:
        paymentMethod === 'mpesa' ? formatTanzanianPhone(phoneNumber as string) : null,
    })
    .returning({ id: depositRequests.id })

  // --- Initiate payment with the appropriate PSP ---

  if (paymentMethod === 'card') {
    try {
      const checkoutResponse = await createSelcomCardCheckout({
        order_id: deposit.id,
        amount,
        currency: 'TZS',
        buyer_name: user.email.split('@')[0],
        buyer_email: user.email,
        redirect_url: redirectUrl as string,
        cancel_url: cancelUrl as string,
        webhook_url: `${APP_URL}/api/webhooks/selcom`,
      })

      if (checkoutResponse.result !== 'SUCCESS' || !checkoutResponse.data) {
        await db
          .update(depositRequests)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(eq(depositRequests.id, deposit.id))
        return NextResponse.json(
          { error: checkoutResponse.message || 'Failed to initiate card checkout' },
          { status: 502 }
        )
      }

      return NextResponse.json(
        {
          depositId: deposit.id,
          paymentMethod: 'card',
          paymentUrl: checkoutResponse.data.payment_gateway_url,
          status: 'submitted',
        },
        { status: 201 }
      )
    } catch (err) {
      await db
        .update(depositRequests)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(eq(depositRequests.id, deposit.id))
      const message = err instanceof Error ? err.message : 'Unexpected error initiating card checkout'
      return NextResponse.json({ error: message }, { status: 502 })
    }
  }

  // paymentMethod === 'mpesa'
  try {
    const zenoResponse = await createZenoPayPayment({
      order_id: deposit.id,
      buyer_email: user.email,
      buyer_name: user.email.split('@')[0],
      buyer_phone: formatTanzanianPhone(phoneNumber as string),
      amount,
      webhook_url: `${APP_URL}/api/webhooks/zenopay`,
    })

    if (zenoResponse.status !== 'success') {
      await db
        .update(depositRequests)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(eq(depositRequests.id, deposit.id))
      return NextResponse.json(
        { error: zenoResponse.message || 'Failed to initiate M-Pesa payment' },
        { status: 502 }
      )
    }

    return NextResponse.json(
      {
        depositId: deposit.id,
        paymentMethod: 'mpesa',
        status: 'submitted',
        message: 'M-Pesa prompt sent. Check your phone and enter your PIN.',
      },
      { status: 201 }
    )
  } catch (err) {
    await db
      .update(depositRequests)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(depositRequests.id, deposit.id))
    const message = err instanceof Error ? err.message : 'Unexpected error initiating M-Pesa payment'
    return NextResponse.json({ error: message }, { status: 502 })
  }
}
