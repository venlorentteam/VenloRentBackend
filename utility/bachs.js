const axios = require('axios')
const crypto = require('crypto')

// The installed @bachs/sdk v0.0.1 package is only a placeholder and exports
// an empty object. Keep the dependency for a future SDK migration, while the
// application uses Bachs' documented REST API in the meantime.
// const { Bachs } = require('@bachs/sdk')
// const bachs = new Bachs({ apiKey: process.env.BACHS_KEY })

const getBachsConfig = () => {
  const apiKey = process.env.BACHS_KEY?.trim()
  if (!apiKey) throw new Error('BACHS_KEY is not configured')

  const baseURL = apiKey.startsWith('sk_sandbox_')
    ? 'https://sandbox-api.bachs.io'
    : 'https://api.bachs.io'

  return { apiKey, baseURL }
}

const bachsRequest = async ({ method, path, data, idempotencyKey }) => {
  const { apiKey, baseURL } = getBachsConfig()

  try {
    const response = await axios({
      method,
      url: `${baseURL}${path}`,
      data,
      timeout: 30000,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(data ? { 'Content-Type': 'application/json' } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
    })
    return response.data
  } catch (error) {
    const providerMessage = error.response?.data?.detail
      || error.response?.data?.message
      || error.message
    const bachsError = new Error(`Bachs request failed: ${providerMessage}`)
    bachsError.status = error.response?.status || 502
    bachsError.code = error.response?.data?.error_code
    throw bachsError
  }
}

// REST adapter shaped around the resources used by VenloRent. This keeps the
// route layer small and makes a future move to the full SDK straightforward.
const bachs = {
  products: {
    get: (productId) => bachsRequest({
      method: 'get',
      path: `/v1/products/${encodeURIComponent(productId)}`,
    }),
  },
  customers: {
    create: (customer, options = {}) => bachsRequest({
      method: 'post',
      path: '/v1/customers',
      data: customer,
      idempotencyKey: options.idempotencyKey,
    }),
  },
  checkoutSessions: {
    create: (checkout, options = {}) => bachsRequest({
      method: 'post',
      path: '/v1/checkout-sessions',
      data: checkout,
      idempotencyKey: options.idempotencyKey,
    }),
  },
  customerSessions: {
    create: (customerId) => bachsRequest({
      method: 'post',
      path: `/v1/customers/${encodeURIComponent(customerId)}/portal-sessions`,
    }),
  },
}

async function getOrCreateBachsCustomer(user) {
  if (user.bachsCustomerId) return user.bachsCustomerId

  const customer = await bachs.customers.create(
    { email: user.email, name: user.fullName },
    { idempotencyKey: `venlorent-customer-${user._id}` }
  )
  user.bachsCustomerId = customer.id
  await user.save()
  return customer.id
}

function verifyBachsSignature(rawBody, secret, timestampHeader, signatureHeader, toleranceSeconds = 300) {
  if (!secret || !timestampHeader || !signatureHeader) return false

  const timestamp = parseInt(timestampHeader, 10)
  if (!Number.isFinite(timestamp)) return false
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false

  const message = `${timestamp}.${rawBody}`
  const expected = crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex')

  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader))
  } catch {
    return false
  }
}

// Previous values were quoted strings such as 'process.env.PRO_MONTHLY', so
// Bachs received that text instead of the configured product identifier.
const PLAN_PRODUCTS = {
  pro: process.env.PRO_MONTHLY?.trim(),
  premium: process.env.PREMIUM_MONTHLY?.trim(),
}

const PRODUCT_TO_PLAN = Object.fromEntries(
  Object.entries(PLAN_PRODUCTS)
    .filter(([, productId]) => productId)
    .map(([plan, productId]) => [productId, plan])
)

let plansCache = { data: null, expiresAt: 0 }
const PLANS_CACHE_TIME = 5 * 60 * 1000

async function getPlanPricing() {
  if (plansCache.data && Date.now() < plansCache.expiresAt) {
    return plansCache.data
  }

  const missingPlans = Object.entries(PLAN_PRODUCTS)
    .filter(([, productId]) => !productId)
    .map(([plan]) => plan)
  if (missingPlans.length) {
    throw new Error(`Missing Bachs product IDs for: ${missingPlans.join(', ')}`)
  }

  const entries = await Promise.all(
    Object.entries(PLAN_PRODUCTS).map(async ([key, productId]) => {
      const product = await bachs.products.get(productId)
      const amount = Number(product.price?.amount)

      if (!Number.isFinite(amount)) {
        throw new Error(`Bachs returned an invalid price for the ${key} plan`)
      }

      return [
        key,
        {
          key,
          name: product.name,
          price: amount,
          currency: product.price?.currency || 'NGN',
          interval: product.billing_cycle?.interval || 'month',
        },
      ]
    })
  )

  plansCache = {
    data: Object.fromEntries(entries),
    expiresAt: Date.now() + PLANS_CACHE_TIME,
  }
  return plansCache.data
}

module.exports = {
  bachs,
  getOrCreateBachsCustomer,
  verifyBachsSignature,
  getPlanPricing,
  PLAN_PRODUCTS,
  PRODUCT_TO_PLAN,
}
