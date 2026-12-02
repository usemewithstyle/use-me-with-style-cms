import assert from 'node:assert/strict'
import { test } from 'node:test'

import { notifyOrderEvent, shouldAlertStaffAboutOrder } from '../src/hooks/notifyOrderEvent'
import { sendNewOrderAlertEmail } from '../src/lib/email'

test('a newly placed unpaid order alerts the orders mailbox and Raisa after it is visible', async () => {
  const order = {
    id: 42,
    orderNumber: 'AO-123456',
    market: 'AO',
    customerName: 'Ana Silva',
    paymentStatus: 'pending',
    status: 'new',
    total: 39490,
    currency: 'AOA',
  }
  const sent: Array<Record<string, unknown>> = []
  let resolveSent!: () => void
  const sentPromise = new Promise<void>((resolve) => { resolveSent = resolve })
  let timeout: ReturnType<typeof setTimeout> | undefined
  const previousKey = process.env.RESEND_API_KEY
  process.env.RESEND_API_KEY = 'test-only'

  try {
    const payload = {
      findByID: async () => order,
      sendEmail: async (message: Record<string, unknown>) => { sent.push(message); if (sent.length === 2) resolveSent() },
      logger: { error: () => {}, warn: () => {} },
    }
    await notifyOrderEvent({ doc: order, operation: 'create', req: { payload }, context: {} } as never)
    await Promise.race([
      sentPromise,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('new order alert was not sent')), 2000) }),
    ])

    assert.equal(sent.length, 2)
    assert.deepEqual(sent.map((message) => message.to).sort(), ['orders@usemewithstyle.shop', 'raisa.bandeira@usemewithstyle.shop'])
    assert.match(String(sent[0].subject), /AO-123456/)
    assert.match(String(sent[0].html), /Pagamento pendente/)
  } finally {
    clearTimeout(timeout)
    if (previousKey === undefined) delete process.env.RESEND_API_KEY
    else process.env.RESEND_API_KEY = previousKey
  }
})

test('a failure sending to the orders mailbox does not prevent Raisa from being alerted', async () => {
  const recipients: string[] = []
  const payload = {
    sendEmail: async ({ to }: { to: string }) => {
      recipients.push(to)
      if (to === 'orders@usemewithstyle.shop') throw new Error('mailbox unavailable')
    },
    logger: { error: () => {} },
  }
  const previousKey = process.env.RESEND_API_KEY
  process.env.RESEND_API_KEY = 'test-only'
  try {
    await sendNewOrderAlertEmail(payload as never, {
      id: 42,
      orderNumber: 'AO-123456',
      market: 'AO',
      customerName: 'Ana Silva',
      paymentStatus: 'pending',
      total: 39490,
      currency: 'Kz',
    })
    assert.deepEqual(recipients.sort(), ['orders@usemewithstyle.shop', 'raisa.bandeira@usemewithstyle.shop'])
  } finally {
    if (previousKey === undefined) delete process.env.RESEND_API_KEY
    else process.env.RESEND_API_KEY = previousKey
  }
})

test('online checkout alerts only after payment, while manual orders alert on creation', () => {
  assert.equal(shouldAlertStaffAboutOrder('create', { paymentMethod: 'multicaixa_express', paymentStatus: 'pending', status: 'new' }), false)
  assert.equal(shouldAlertStaffAboutOrder('update', { paymentMethod: 'multicaixa_express', paymentStatus: 'paid', status: 'processing' }, { paymentStatus: 'pending' }), true)
  assert.equal(shouldAlertStaffAboutOrder('update', { paymentMethod: 'multicaixa_express', paymentStatus: 'paid', status: 'processing' }, { paymentStatus: 'paid' }), false)
  assert.equal(shouldAlertStaffAboutOrder('create', { paymentMethod: 'manual_whatsapp', paymentStatus: 'awaiting_manual_review', status: 'payment_review' }), true)
  assert.equal(shouldAlertStaffAboutOrder('update', { paymentMethod: 'manual_whatsapp', paymentStatus: 'paid', status: 'processing' }, { paymentStatus: 'awaiting_manual_review' }), false)
  assert.equal(shouldAlertStaffAboutOrder('update', { paymentMethod: 'multicaixa_express', paymentStatus: 'paid', status: 'cancelled' }, { paymentStatus: 'pending' }), false)
})
