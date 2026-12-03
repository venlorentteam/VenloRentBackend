const express = require("express")
// const nodemailer = require("nodemailer")
const bcrypt = require("bcrypt")
const jwt = require("jsonwebtoken")
const crypto = require("crypto")
const { OAuth2Client } = require("google-auth-library")
const axios = require("axios")
const multer = require("multer")
const User = require("./models/User")
const Property = require("./models/Property")
const Request = require("./models/Request")
const Bookmark = require("./models/Bookmark")
const Comment = require("./models/Comment")
const RequestResponse = require("./models/RequestResponse")
const Discussion = require("./models/Discussion")
const KycSubmission = require("./models/KycSubmission")
const Order = require("./models/Order")
const Subscription = require("./models/Subscription.js")
const SubscriptionPayment = require("./models/SubscriptionPayment.js")
const Follow = require("./models/Follow")
const Report = require("./models/Report")
const Admin = require("./models/Admin")
const Conversation = require("./models/Conversation")
const Message = require("./models/Messages")
const Notification = require("./models/Notification")
const ProcessedWebhookEvent = require('./models/ProcessedWebhookEvent')

//Middlewares
const authMiddleware = require("./middleware/authMiddleware") //Token decrypter and userID extractor 
const adminAuthMiddleware = require("./middleware/adminAuthMiddleware") 

// Helpers
const notify = require("./utility/notify")
const { scoreProperty, scoreMarketListingForAgent, scoreRequestForAgent } = require("./utility/feedScoring")
const { expireOverdueOrders, ORDER_WINDOW_HOURS, TERMINAL_ORDER_STATUSES } = require("./utility/orderLifecycle.js")
const { expireOverdueRequests, isRequestExpired, REQUEST_WINDOW_DAYS } = require("./utility/requestLifecycle.js")
const { getResendClient, renderOtpEmail, renderWelcomeEmail, renderPasswordResetEmail, renderPasswordChangedEmail, renderListingOrderedEmail, renderSubscriptionConfirmedEmail, renderEmailChangeAlertEmail } = require("./emails")
const { validateEmailThoroughly } = require("./emails/emailValidation")
const { loginLimiter, otpLimiter, verifyLimiter, registerLimiter, googleAuthLimiter, passwordResetLimiter } = require('./utility/rateLimiters')
const { bachs, verifyBachsSignature, getOrCreateBachsCustomer, getPlanPricing, PLAN_PRODUCTS, PRODUCT_TO_PLAN } = require('./utility/bachs')
const { cloudinary, avatarUpload, kycUpload, listingUpload } = require("./utility/cloudinary")

require("dotenv").config()
const router = express.Router()
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)

// Keep token creation and public user fields identical across password, OTP,
// and Google authentication. Provider identifiers and password hashes never
// leave the backend.
const issueAuthToken = (user) => jwt.sign(
  { id: user._id, email: user.email },
  process.env.JWT_SECRET,
  { expiresIn: process.env.AUTH_TOKEN_EXPIRES_IN || "730h" }
)

const serializeAuthUser = (user) => ({
  id: user._id,
  email: user.email,
  role: user.role,
  fullName: user.fullName,
  username: user.username,
  phone: user.phone,
  bio: user.bio,
  country: user.country,
  avatar: user.avatar,
  emailVerified: user.emailVerified,
  kycStatus: user.kycStatus,
  plan: user.plan,
  authMethods: {
    password: Boolean(user.password),
    google: Boolean(user.authProviders?.google?.subject),
  },
})

const hashValue = (value) => crypto
  .createHash("sha256")
  .update(value)
  .digest("hex")

const googleCanVerifyMailbox = (payload) => Boolean(
  payload.email_verified &&
  (payload.email?.endsWith("@gmail.com") || payload.hd)
)

const verifyGoogleCredential = async ({ credential, nonceToken }) => {
  if (!process.env.GOOGLE_CLIENT_ID) {
    const error = new Error("Google authentication is not configured")
    error.status = 503
    throw error
  }
  if (!credential || !nonceToken) {
    const error = new Error("Google credential and nonce are required")
    error.status = 400
    throw error
  }

  let nonceClaims
  try {
    nonceClaims = jwt.verify(nonceToken, process.env.JWT_SECRET)
  } catch {
    const error = new Error("The Google sign-in attempt expired. Please try again.")
    error.status = 400
    throw error
  }

  if (nonceClaims.purpose !== "google-auth-nonce") {
    const error = new Error("Invalid Google sign-in attempt")
    error.status = 400
    throw error
  }

  const ticket = await googleClient.verifyIdToken({
    idToken: credential,
    audience: process.env.GOOGLE_CLIENT_ID,
  })
  const payload = ticket.getPayload()

  if (!payload?.sub || !payload.email || !payload.email_verified) {
    const error = new Error("Google did not return a verified email address")
    error.status = 401
    throw error
  }
  if (!payload.nonce || hashValue(payload.nonce) !== nonceClaims.nonceHash) {
    const error = new Error("Google sign-in security check failed. Please try again.")
    error.status = 401
    throw error
  }

  return payload
}

const sendVerificationOtp = async (user) => {
  const otp = crypto.randomInt(100000, 999999).toString()
  user.otp = otp
  user.otpExpires = new Date(Date.now() + 10 * 60 * 1000)
  await user.save()

  const resend = getResendClient()
  await resend.emails.send({
    from: process.env.AUTH_EMAIL,
    to: user.email,
    subject: "Verify your email",
    html: renderOtpEmail(otp),
  })
}

const slugify = (value = "") => value
  .toString()
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 80)

// Snapshot Builder for Notifications
const propertySnapshot = (p) => ({
  title:    p.title || "",
  image:    p.media?.[0]?.url || "",
  price:    p.amount ? `₦${Number(p.amount).toLocaleString("en-NG")}` : "",
  location: [p.location?.town, p.location?.state].filter(Boolean).join(", "),
})
const requestSnapshot = (r) => ({
  title:    r.description?.slice(0, 60) || "",
  image:    "",
  price:    r.budget || "",
  location: [r.location?.town, r.location?.state].filter(Boolean).join(", "),
})

// Returns true when `userDoc` has blocked `otherUserId`.
const hasBlockedUser = (userDoc, otherUserId) =>
  Array.isArray(userDoc?.blockedUsers) &&
  userDoc.blockedUsers.some((id) => String(id) === String(otherUserId))

// Resolve the "other person" in a 1-to-1 conversation.
const getConversationPartnerId = (conversation, userId) =>
  conversation?.participants?.find((p) => String(p?._id || p) !== String(userId))?._id?.toString?.() ||
  conversation?.participants?.find((p) => String(p?._id || p) !== String(userId))?.toString?.() ||
  null

// Dedicated upload middleware so multer errors return predictable JSON messages.
const kycUploadMiddleware = (req, res, next) => {
  const handler = kycUpload.fields([{ name: "addressProof", maxCount: 1 }])

  handler(req, res, (err) => {
    if (!err) return next()
    // Multer's own "file too large" error.
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ message: "Each file must be under 2MB" })
    }

    return res.status(400).json({ message: err.message || "Invalid upload payload" })
  })
}

// Dedicated upload middleware for listing uploads so multer errors return as JSON
const listingUploadMiddleware = (req, res, next) => {
  const handler = listingUpload.array("media", 5)

  handler(req, res, (err) => {
    if (!err) return next()
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ message: "Each file must be under 5MB" })
    }
    return res.status(400).json({ message: err.message || "Invalid upload payload" })
  })
}

// ==================================================================
// Lightweight banned-phrase list for pre-publish moderation.
// Keep this small to avoid false positives; expand gradually from real report data.
// ==================================================================
const BANNED_TERMS = [
  "wire transfer",
  "pay before inspection",
  "crypto only",
  "urgent payment",
  "whatsapp",
  "telegram",
  "call me",
]

// Normalizes text for case-insensitive moderation checks.
const normalize = (value = "") => value.toString().toLowerCase().trim()

// Rule-based content moderation for title/description.
const checkContentModeration = ({ title = "", description = "" }) => {
  const haystack = `${normalize(title)} ${normalize(description)}`
  const hits = BANNED_TERMS.filter((term) => haystack.includes(term))

  return {
    isBlocked: hits.length > 0,
    reasons: hits.map((term) => `Banned phrase detected: "${term}"`),
  }
}
const normalizeOrderStatus = (value = "") => normalize(value)

const toTitleCase = (value = "") =>
  value
    .toString()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase())

const formatCurrency = (value = 0) =>
  new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    maximumFractionDigits: 0,
  }).format(Number(value || 0))

const formatRelativeTime = (dateLike) => {
  if (!dateLike) return "Recently"

  const date = new Date(dateLike)
  if (Number.isNaN(date.getTime())) return "Recently"

  const diffMs = Date.now() - date.getTime()
  const diffMinutes = Math.max(Math.floor(diffMs / 60000), 0)
  if (diffMinutes < 60) return `${Math.max(diffMinutes, 1)}m ago`

  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) return `${diffHours}h ago`

  const diffDays = Math.floor(diffHours / 24)
  return `${diffDays}d ago`
}

const formatLocationLabel = (location = {}) =>
  [location?.town, location?.state].filter(Boolean).join(", ") || "N/A"

const mapRequestDisplayStatus = (request = {}) => {
  const normalizedStatus = normalize(request.status || "")
  if (normalizedStatus === "open") {
    return Number(request.responseCount || 0) > 0 ? "Matched" : "Open"
  }
  if (normalizedStatus === "closed") return "Closed"
  if (normalizedStatus === "expired") return "Expired"
  return toTitleCase(normalizedStatus || "Open")
}

// Helper for Payout Details check
  const hasCompletePayoutDetails = (payoutDetails = {}) =>
    ["bankName", "accountName", "accountNumber", "payoutMethod"].every(
      (field) => payoutDetails?.[field]?.toString().trim()
    )

// Health check route
router.get("/", async (req, res) => {
  try {
    res.status(200).json({ message: "Server is listening for incoming requests" })
  } catch (error) {
    res.status(500).json({ message: "Server Error" })
  }
})

// Create a short-lived, signed challenge. The raw nonce is also passed to
// Google, while only its hash is trusted when the credential returns.
router.get("/auth/google/nonce", googleAuthLimiter, (req, res) => {
  const nonce = crypto.randomBytes(32).toString("hex")
  const nonceToken = jwt.sign(
    { purpose: "google-auth-nonce", nonceHash: hashValue(nonce) },
    process.env.JWT_SECRET,
    { expiresIn: "5m" }
  )

  return res.json({ nonce, nonceToken })
})

// Exchange the one-time Google credential for either a VenloRent session or
// a short-lived signup ticket. The Google ID token is deliberately not saved.
router.post("/auth/google", googleAuthLimiter, async (req, res) => {
  try {
    const payload = await verifyGoogleCredential(req.body)
    const user = await User.findOne({ "authProviders.google.subject": payload.sub })

    if (user) {
      if (user.status !== "active") {
        return res.status(403).json({
          message: `Your account is currently ${user.status}. Please contact support for assistance.`,
        })
      }

      if (!user.emailVerified) {
        await sendVerificationOtp(user)
        return res.json({
          user: serializeAuthUser(user),
          requiresEmailOtp: true,
        })
      }

      return res.json({
        token: issueAuthToken(user),
        user: serializeAuthUser(user),
        requiresEmailOtp: false,
      })
    }

    const existingEmail = await User.findOne({ email: payload.email.toLowerCase() })
    if (existingEmail) {
      return res.status(409).json({
        code: "ACCOUNT_LINK_REQUIRED",
        message: "An account already uses this email. Sign in with your password, then link Google in Security settings.",
      })
    }

    const signupToken = jwt.sign(
      {
        purpose: "google-signup",
        googleSubject: payload.sub,
        email: payload.email.toLowerCase(),
        fullName: payload.name || "",
        avatar: payload.picture || "",
        googleCanVerifyMailbox: googleCanVerifyMailbox(payload),
      },
      process.env.JWT_SECRET,
      { expiresIn: "10m" }
    )

    return res.json({
      needsProfile: true,
      signupToken,
      profile: {
        email: payload.email.toLowerCase(),
        fullName: payload.name || "",
        avatar: payload.picture || "",
      },
    })
  } catch (error) {
    return res.status(error.status || 401).json({
      message: error.message || "Google authentication failed",
    })
  }
})

router.post("/auth/google/complete", googleAuthLimiter, async (req, res) => {
  try {
    const { signupToken, fullName, username, role = "regular", acceptedTerms } = req.body

    if (acceptedTerms !== true) {
      return res.status(400).json({ message: "You must accept the terms to register" })
    }

    let signup
    try {
      signup = jwt.verify(signupToken, process.env.JWT_SECRET)
    } catch {
      return res.status(400).json({ message: "Your Google signup session expired. Please start again." })
    }

    if (signup.purpose !== "google-signup" || !signup.googleSubject || !signup.email) {
      return res.status(400).json({ message: "Invalid Google signup session" })
    }

    const fullNameText = fullName?.trim()
    const usernameText = username?.trim().toLowerCase()
    if (!fullNameText || !usernameText) {
      return res.status(400).json({ message: "Full name and username are required" })
    }
    if (fullNameText.length > 100) {
      return res.status(400).json({ message: "Full name cannot exceed 100 characters" })
    }
    if (usernameText.length < 3 || usernameText.length > 30 || !/^@?[a-zA-Z0-9_]+$/.test(usernameText)) {
      return res.status(400).json({ message: "Choose a valid username between 3 and 30 characters" })
    }
    if (!["regular", "agent"].includes(role)) {
      return res.status(400).json({ message: "Invalid role" })
    }

    const duplicate = await User.findOne({
      $or: [
        { email: signup.email },
        { username: usernameText },
        { "authProviders.google.subject": signup.googleSubject },
      ],
    })
    if (duplicate) {
      return res.status(409).json({ message: "Email, username, or Google account is already in use" })
    }

    const verifiedByGoogle = Boolean(signup.googleCanVerifyMailbox)
    const user = await User.create({
      fullName: fullNameText,
      email: signup.email,
      username: usernameText,
      role,
      avatar: signup.avatar || "",
      termsAcceptedAt: new Date(),
      emailVerified: verifiedByGoogle,
      emailVerificationMethod: verifiedByGoogle ? "google" : null,
      emailVerifiedAt: verifiedByGoogle ? new Date() : null,
      authProviders: {
        google: {
          subject: signup.googleSubject,
          emailAtLink: signup.email,
          linkedAt: new Date(),
        },
      },
    })

    if (!verifiedByGoogle) await sendVerificationOtp(user)

    const response = {
      user: serializeAuthUser(user),
      requiresEmailOtp: !verifiedByGoogle,
    }
    // Unverified third-party Google addresses receive a VenloRent session
    // only after the existing OTP endpoint proves mailbox ownership.
    if (verifiedByGoogle) response.token = issueAuthToken(user)

    return res.status(201).json(response)
  } catch (error) {
    const status = error?.code === 11000 ? 409 : 500
    return res.status(status).json({
      message: status === 409 ? "This account is already registered" : "Failed to complete Google signup",
    })
  }
})

router.post("/auth/google/link", authMiddleware, googleAuthLimiter, async (req, res) => {
  try {
    const payload = await verifyGoogleCredential(req.body)
    const user = await User.findById(req.user.id)
    if (!user) return res.status(404).json({ message: "User not found" })

    if (payload.email.toLowerCase() !== user.email.toLowerCase()) {
      return res.status(400).json({
        message: "Link the Google account that uses the same email as your VenloRent account.",
      })
    }

    const linkedElsewhere = await User.findOne({
      "authProviders.google.subject": payload.sub,
      _id: { $ne: user._id },
    })
    if (linkedElsewhere) {
      return res.status(409).json({ message: "That Google account is already linked" })
    }

    user.authProviders = user.authProviders || {}
    user.authProviders.google = {
      subject: payload.sub,
      emailAtLink: payload.email.toLowerCase(),
      linkedAt: new Date(),
    }
    if (googleCanVerifyMailbox(payload)) {
      user.emailVerified = true
      user.emailVerificationMethod = "google"
      user.emailVerifiedAt = user.emailVerifiedAt || new Date()
    }
    await user.save()

    return res.json({
      success: true,
      user: serializeAuthUser(user),
      message: "Google account linked successfully",
    })
  } catch (error) {
    return res.status(error.status || 500).json({
      message: error.message || "Failed to link Google account",
    })
  }
})

/*=========================================
  Register a new user
  =========================================*/
router.post("/auth/register", registerLimiter, async (req, res) => {
  try {
    const { fullName, email, username, password, role = "regular", website, acceptedTerms} = req.body

    if (acceptedTerms !== true) {
      return res.status(400).json({
        message: "You must confirm you are 18 or older and accept the terms to register",
      })
    }

    if (website && website.toString().trim() !== "") {
      return res.status(201).json({
        success: true,
        message: "User registered successfully",
      })
    }

    if (!fullName || !email || !username || !password) {
      return res.status(400).json({ message: "Please fill all required fields" })
    }

    const fullNameText = fullName.trim()
    const emailText = email.trim()
    const usernameText = username.trim()
    const passwordText = password

    const errors = {}

    if (emailText.length > 254) {
      errors.email = "Email length cannot surpass 254 characters"
    } else {
      const emailCheck = await validateEmailThoroughly(emailText)
      if (!emailCheck.valid) errors.email = emailCheck.reason
    }

    if (fullNameText.length > 100) {
      errors.fullName = "Full name length cannot surpass 100 characters"
    }

    if (usernameText.length > 30) {
      errors.username = "Username length cannot surpass 30 characters"
    } else if (!/^@?[a-zA-Z0-9_]+$/.test(usernameText)) {
      errors.username = "Username can only contain letters, numbers, and underscores"
    }

    if (passwordText.length < 6) {
      errors.password = "Password must be at least 6 characters"
    } else if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*(),.?":{}|<>_\-+=~`[\]\\/;'])[^\s]{6,}$/u.test(passwordText)) {
      errors.password = "Password must contain at least one capital letter, one number, and one special character"
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ errors })
    }

    if (!["regular", "agent"].includes(role)) {
      return res.status(400).json({ message: "Invalid role" })
    }

    const existingUser = await User.findOne({
      $or: [
        { email: emailText.toLowerCase() },
        { username: usernameText.toLowerCase() },
      ],
    })

    if (existingUser) {
      return res.status(409).json({ message: "Email or username already in use" })
    }

    const otp = crypto.randomInt(100000, 999999).toString()
    const otpExpires = new Date(Date.now() + 10 * 60 * 1000) //Valid for 10 mins

    const user = await User.create({
      fullName: fullNameText,
      email: emailText.toLowerCase(),
      username: usernameText.toLowerCase(),
      password: passwordText,
      role,
      otp,
      otpExpires,
      termsAcceptedAt: new Date(),
    })

    const resend = getResendClient()
    await resend.emails.send({
      from: process.env.AUTH_EMAIL,
      to: user.email,
      subject: "Verify your email",
      html: renderOtpEmail(otp),
    })

    return res.status(201).json({
      success: true,
      message: "User registered successfully",
      user: { email: user.email, role: user.role },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to register user",
      error: error.message,
    })
  }
})

// =====================================
// Login an existing user
// =====================================
router.post("/auth/login", loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body

    if (!email || !password) {
      return res.status(400).json({
        message: "email and password are required",
      })
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() })

    if (!user) {
      return res.status(401).json({ message: "Invalid credentials" })
    }

    if (user.status !== "active") {
      return res.status(403).json({
        message: `Your account is currently ${user.status}. Please contact support for assistance.`,
      })
    }

    if (!user.password) {
      return res.status(409).json({
        code: "GOOGLE_SIGN_IN_REQUIRED",
        message: "This account uses Google sign-in. Use Continue with Google, or set a password through password recovery.",
      })
    }

    // Compare provided password with hashed password in DB using the model's comparePassword method.
    const isPasswordValid = await user.comparePassword(password)
    if (!isPasswordValid) {
      return res.status(401).json({ message: "Incorrect email or password" })
    }

    if (!user.emailVerified){
      //Generate OTP and expiration time
      const otp = crypto.randomInt(100000, 999999).toString()
      const otpExpires = new Date(Date.now() + 10 * 60 * 1000) // OTP valid for 10 minutes
      
      //Send OTP email
      const resend = getResendClient()
      await resend.emails.send({
        from: process.env.AUTH_EMAIL,
        to: email,
        subject: "Verify your email",
        html: renderOtpEmail(otp),
      })

      //Save New OTP and Expiry
      user.otp = otp
      user.otpExpires = otpExpires
      await user.save()

      return res.status(400).json({
        isEmailVerified: false,
        role: user.role,
        message: "Please verify your email. A new OTP has been sent",
      })
    }

    // Previous inline token/user construction was replaced by the shared
    // helpers so every authentication method returns the same safe shape.
    // const token = jwt.sign(...)
    const token = issueAuthToken(user)
    return res.status(200).json({
      message: "Login successful",
      token,
      user: serializeAuthUser(user),
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to login" + error.message,
      error: error.message,
    })
  }
})

// =====================================
// Check user availability
// =====================================
router.post("/auth/check-user", async (req, res) => {
  try {
    const email = req.body?.email?.toLowerCase().trim()
    const username = req.body?.username?.toLowerCase().trim()
    // exclude user id in edit account setup
    const excludeId = req.body?.excludeId // pass current user's id when editing

    if (!email && !username) {
      return res.status(400).json({
        message: "Provide email and/or username",
      })
    }

    const query = []
    if (email) query.push({ email })
    if (username) query.push({ username })

    // Build the filter, excluding the current user if provided
    const filter = { $or: query }
    if (excludeId) filter._id = { $ne: excludeId }

    const existingUsers = await User.find(filter).select("email username")

    const emailExists = email
      ? existingUsers.some((u) => u.email === email)
      : false

    const usernameExists = username
      ? existingUsers.some((u) => u.username === username)
      : false

    return res.status(200).json({
      emailExists,
      usernameExists,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Error checking user availability",
      error: error.message,
    })
  }
})

// =====================================
// Verify OTP
// =====================================
router.post("/auth/email-verify", verifyLimiter, async (req, res) => {
  try {
    const { email, otp } = req.body

    const user = await User.findOne({ email: email.toLowerCase().trim() })
    if (!user) return res.status(400).json({ message: "User not found" })

    // Block guessing once locked out.
    if (user.otpLockedUntil && Date.now() < new Date(user.otpLockedUntil).getTime()) {
      const secondsLeft = Math.ceil((new Date(user.otpLockedUntil).getTime() - Date.now()) / 1000)
      return res.status(429).json({
        message: `Too many attempts. Try again in ${secondsLeft}s or request a new code.`,
      })
    }

    if (!user.otp || !user.otpExpires || Date.now() > user.otpExpires) {
      return res.status(400).json({ message: "OTP expired" })
    }

    if (user.otp !== otp) {
      user.otpAttempts = (user.otpAttempts || 0) + 1

      // Lock out after 5 wrong guesses — force a resend instead of letting them keep trying.
      if (user.otpAttempts >= 5) {
        user.otpLockedUntil = new Date(Date.now() + 15 * 60 * 1000) // 15 min lockout
        user.otp = null
        user.otpExpires = null
        await user.save()
        return res.status(429).json({
          message: "Too many incorrect attempts. Please request a new code.",
        })
      }

      await user.save()
      return res.status(400).json({ message: "Invalid OTP" })
    }

    // Success — reset attempt counters.
    user.emailVerified = true
    user.emailVerificationMethod = "otp"
    user.emailVerifiedAt = new Date()
    user.otp = null
    user.otpExpires = null
    user.otpAttempts = 0
    user.otpLockedUntil = null
    await user.save()

    // Send welcome email 
    try {
      const resend = getResendClient()
      await resend.emails.send({
        from: process.env.AUTH_EMAIL,
        to: user.email,
        subject: "Welcome to VenloRent",
        html: renderWelcomeEmail(user.fullName),
      })
    } catch (emailError) {
      console.error("Failed to send welcome email:", emailError.message)
    }

    const token = issueAuthToken(user)
    res.json({
      success: true,
      token,
      user: serializeAuthUser(user),
      message: "Email verified successfully!",
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: "Server error" })
  }
})

// =====================================
// Resend OTP (Email Verification)
// =====================================
router.post("/auth/resend-otp", otpLimiter, async (req, res) => {
  try {
    const { email } = req.body

    if (!email) {
      return res.status(400).json({ message: "Email is required" })
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() })
    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    if (user.emailVerified) {
      return res.status(400).json({ message: "Email already verified" })
    }

    // Generate new OTP and expiry
    const otp = crypto.randomInt(100000, 999999).toString()
    const otpExpires = new Date(Date.now() + 10 * 60 * 1000)

    user.otp = otp
    user.otpExpires = otpExpires
    await user.save()

    // Send OTP email with Resend
    const resend = getResendClient()
    await resend.emails.send({
      from: process.env.AUTH_EMAIL,
      to: user.email,
      subject: "Verify your email",
      html: renderOtpEmail(otp),
    })

    const userData = {
      email: user.email,
      role: user.role,
    }

    return res.status(200).json({
      success: true,
      user: userData,
      message: "OTP resent successfully",
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to resend OTP",
      error: error.message,
    })
  }
})


// =====================================
// Profile route (protected)
// =====================================

// Fetches user data on page reload or for profile management.
router.get("/profile", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-otp -otpExpires")

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    if (user.pendingEmail && user.pendingEmailOtpExpires && Date.now() > user.pendingEmailOtpExpires) {
      user.pendingEmail = null
      user.pendingEmailOtp = null
      user.pendingEmailOtpExpires = null
      await user.save()
    }

    const [followersCount, followingCount] = await Promise.all([
      Follow.countDocuments({ following: user._id }),
      Follow.countDocuments({ follower: user._id }),
    ])

    const safeUser = user.toObject()
    safeUser.authMethods = {
      password: Boolean(user.password),
      google: Boolean(user.authProviders?.google?.subject),
    }
    delete safeUser.password
    delete safeUser.authProviders
    delete safeUser.otp
    delete safeUser.otpExpires
    delete safeUser.otpAttempts
    delete safeUser.otpLockedUntil
    delete safeUser.pendingEmailOtp
    delete safeUser.pendingEmailOtpExpires
    delete safeUser.resetPasswordToken
    delete safeUser.resetPasswordExpires

    return res.status(200).json({
      success: true,
      user: safeUser,
      followersCount,
      followingCount,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch profile" })
  }
})

// Public profile lookup by user id (for viewing other users).
router.get("/users/:id", async (req, res) => {
  try {
    // Optional auth: include isFollowing without requiring login.
    let viewerId = null
    const authHeader = req.headers.authorization || ""
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1]
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        viewerId = decoded?.id || null
      } catch (err) {
        viewerId = null
      }
    }

    const user = await User.findById(req.params.id).select(
      "fullName username avatar plan role kycStatus createdAt"
    )

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    const [followersCount, followingCount, isFollowing] = await Promise.all([
      Follow.countDocuments({ following: user._id }),
      Follow.countDocuments({ follower: user._id }),
      viewerId
        ? Follow.exists({ follower: viewerId, following: user._id })
        : Promise.resolve(false),
    ])

    return res.status(200).json({
      success: true,
      user,
      followersCount,
      followingCount,
      isFollowing: !!isFollowing,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch user" })
  }
})

// Follow or unfollow a user (protected)
router.post("/users/:id/follow", authMiddleware, async (req, res) => {
  try {
    const targetId = req.params.id
    if (!targetId) {
      return res.status(400).json({ message: "User id is required" })
    }
    if (targetId === req.user.id) {
      return res.status(400).json({ message: "You cannot follow yourself" })
    }

    const target = await User.findById(targetId).select("_id")
    if (!target) {
      return res.status(404).json({ message: "User not found" })
    }

    const { followed } = req.body
    const filter = { follower: req.user.id, following: targetId }

    let exists = await Follow.exists(filter)
    if (followed === true) {
      await Follow.updateOne(filter, { $setOnInsert: filter }, { upsert: true })
    } else if (followed === false) {
      await Follow.deleteOne(filter)
    } else {
      // Toggle if not explicitly passed.
      if (exists) {
        await Follow.deleteOne(filter)
      } else {
        await Follow.updateOne(filter, { $setOnInsert: filter }, { upsert: true })
      }
    }

    const [followersCount, followingCount, isFollowing] = await Promise.all([
      Follow.countDocuments({ following: targetId }),
      Follow.countDocuments({ follower: targetId }),
      Follow.exists(filter),
    ])
    // Send notification only when a new follow is created, not on unfollow or toggle that results in unfollow.
    if (followed === true || (!exists && followed === undefined)) {
      await notify({
        recipient:  targetId,
        sender:     req.user.id,
        type:       "follow",
      })
    }
    return res.status(200).json({
      success: true,
      isFollowing: !!isFollowing,
      followersCount,
      followingCount,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to update follow status" })
  }
})

router.post('/auth/password-recovery', passwordResetLimiter, async (req, res) =>{
  try{
    const { email } = req.body

    if (!email){
      return res.status(400).json({message: "Email is required"})
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() })
    if(!user){
      return res.status(400).json({success: false, message: "Email is not registered with VenloRent"})
    }

    // Generate a secure random token — this is what goes in the email link
    // We store only the HASHED version in the DB (same principle as passwords)
    const rawToken    = crypto.randomBytes(32).toString('hex')
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex')
    const expires     = new Date(Date.now() + 30 * 60 * 1000) // 30 minutes

    user.resetPasswordToken =  hashedToken
    user.resetPasswordExpires = expires
    await user.save()

    // The raw token goes in the URL — never the hashed one
    const resetUrl = `${process.env.APP_URL}/password-reset?token=${rawToken}`

    const resend = getResendClient()
    await resend.emails.send({
      from:    process.env.AUTH_EMAIL,
      to:      user.email,
      subject: 'Reset your VenloRent password',
      html:    renderPasswordResetEmail(user.fullName, resetUrl),
    })

    return res.status(200).json({success: true, message: "If email exists, reset link has been sent to it"})
  }catch(error){
    return res.status(500).json({message: "Failed to process request"})
  }
})

router.get('/auth/reset-password/:token', async (req, res) => {
  try {
    const { token } = req.params

    if (!token) {
      return res.status(400).json({ message: 'Token is required' })
    }

    // Hash the incoming raw token to compare with what's stored
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex')

    const user = await User.findOne({
      resetPasswordToken:   hashedToken,
      resetPasswordExpires: { $gt: Date.now() },   // not expired
    })

    if (!user) {
      return res.status(400).json({
        valid:   false,
        message: 'This reset link is invalid or has expired.',
      })
    }

    return res.status(200).json({
      valid:   true,
      message: 'Token is valid',
    })

  } catch (error) {
    console.error('Token validation error:', error)
    return res.status(500).json({ message: 'Failed to validate token' })
  }
})

router.post('/auth/password-reset', async (req, res) =>{
  try{
    const { token, password, confirmPassword } = req.body
    if (!token || !password || !confirmPassword) {
      return res.status(400).json({ message: 'All fields are required' })
    }

    if (password !== confirmPassword) {
      return res.status(400).json({ message: 'Passwords do not match' })
    }

    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' })
    }

    // Hash the incoming token to look up in DB
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex')

    const user = await User.findOne({
      resetPasswordToken:   hashedToken,
      resetPasswordExpires: { $gt: Date.now() },
    })

    if (!user) {
      return res.status(400).json({
        message: 'This reset link is invalid or has expired. Please request a new one.',
      })
    }

    // Set the new password — pre-save hook handles hashing
    user.password = password
    user.emailVerified = true
    user.emailVerificationMethod = user.emailVerificationMethod || "otp"
    user.emailVerifiedAt = user.emailVerifiedAt || new Date()
    user.resetPasswordToken = null // invalidate immediately
    user.resetPasswordExpires = null
    await user.save() // pre-save hook fires here

    // Notify user that their password changed
    const resend = getResendClient()
    await resend.emails.send({
      from: process.env.AUTH_EMAIL,
      to: user.email,
      subject: 'Your VenloRent password was changed',
      html: renderPasswordChangedEmail(user.fullName),
    })

    return res.status(200).json({
      success: true,
      message: 'Password reset successful. You can now log in.',
    })
  }catch(error){
    return res.status(500).json({message: "Failed to process this request"})
  }
})

/* ==================================================
    Password Change Endpoint
   =================================================*/
   router.patch('/change-password', authMiddleware, async (req, res) => {
    try{
      const userId = req.user?.id
      const { oldpass, pass1, pass2 } = req.body
      
      if(!oldpass || !pass1 || !pass2) return res.status(400).json({message: "Please enter all required fields"})
  
      if (pass1.length < 6) return res.status(400).json({ message: "Password must be at least 6 characters" })
      if(pass1 !== pass2) return res.status(400).json({message: "Both new passwords don't match"})
      if (!/^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9]).+$/.test(pass1)) {
        return res.status(400).json({
          message: "Password must contain at least one letter, one number, and one special character",
        })
      }
      const user = await User.findById(userId).select("fullName email password")
      if (!user) return res.status(404).json({ message: "User not found" })
      if (!user.password) {
        return res.status(409).json({
          code: "PASSWORD_NOT_SET",
          message: "This account does not have a password yet. Use password recovery to set one.",
        })
      }
  
      const passwordMatch = await bcrypt.compare(oldpass, user.password)
      if(!passwordMatch) return res.status(400).json({message: "Incorrect password"})

      const isSamePassword = await bcrypt.compare(pass1, user.password)
      if (isSamePassword) {
        return res.status(400).json({ message: "New password must be different from your current password" })
      }
      user.password = pass1
      await user.save()
      
      const resend = getResendClient()
      await resend.emails.send({
        from:    process.env.AUTH_EMAIL,
        to:      user.email,
        subject: 'Your VenloRent password was changed',
        html:    renderPasswordChangedEmail(user.fullName),
      })

      return res.status(200).json({success: true, message: "Password changed successfully"})
    }catch(error){
      return res.status(500).json({
        error: error.message
      })
    }
   })

router.patch('/edit-account', authMiddleware, avatarUpload.single("avatar"), async (req, res) => {
  try {
    const { fullName, username, email, phone, bio, country } = req.body
    const userId = req.user?.id

    const errors = {}

    // Only validate fields that were actually sent
    if (fullName !== undefined && !fullName.trim()) {
      errors.fullName = "Full name cannot be empty"
    }
    if (username !== undefined) {
      if (!username.trim()) errors.username = "Username cannot be empty"
      else if (!/^@?[a-zA-Z0-9_]+$/.test(username)) {
        errors.username = "Username can only contain letters, numbers, and underscores"
      }
    }
    if (email !== undefined) {
      if (!email.trim()) {
        errors.email = "Email cannot be empty"
      } else {
        const emailCheck = await validateEmailThoroughly(email.trim())
        if (!emailCheck.valid) errors.email = emailCheck.reason
      }
    }
    if (phone !== undefined && !phone.trim()) errors.phone = "Phone number cannot be empty"
    if (country !== undefined && !country.trim()) errors.country = "Country cannot be empty"
    if (bio !== undefined && bio.trim().length > 100) errors.bio = "Bio mustn't exceed 100 characters"

    if (Object.keys(errors).length > 0) {
      if (req.file?.filename) await cloudinary.uploader.destroy(req.file.filename).catch(() => {})
      return res.status(400).json({ message: "Validation failed", errors })
    }

    // Conflict check — only run against fields that were actually submitted
    if (username !== undefined || email !== undefined) {
      const orConditions = []
      if (username !== undefined) orConditions.push({ username: username.toLowerCase() })
      if (email !== undefined) orConditions.push({ email: email.toLowerCase().trim() })

      const conflict = await User.findOne({ _id: { $ne: userId }, $or: orConditions })
      if (conflict) {
        if (req.file?.filename) await cloudinary.uploader.destroy(req.file.filename).catch(() => {})
        const conflictErrors = {}
        if (email !== undefined && conflict.email === email.toLowerCase().trim()) {
          conflictErrors.email = "Email is already taken"
        }
        if (username !== undefined && conflict.username === username.toLowerCase()) {
          conflictErrors.username = "Username is already taken"
        }
        return res.status(409).json({ message: "Conflict", errors: conflictErrors })
      }
    }

    const currentUser = await User.findById(userId).select("email avatar fullName")

    // Build updateData from only what was sent
    const updateData = {}
    if (fullName !== undefined) updateData.fullName = fullName.trim()
    if (username !== undefined) updateData.username = username.toLowerCase().trim()
    if (phone !== undefined) updateData.phone = phone.trim()
    if (bio !== undefined) updateData.bio = bio.trim()
    if (country !== undefined) updateData.country = country.trim()

    let pendingEmailConfirmation = false

    if (email !== undefined) {
      const emailChanged = currentUser.email.toLowerCase() !== email.toLowerCase().trim()

      if (emailChanged) {
        const otp = crypto.randomInt(100000, 999999).toString()
        updateData.pendingEmail = email.toLowerCase().trim()
        updateData.pendingEmailOtp = otp
        updateData.pendingEmailOtpExpires = new Date(Date.now() + 10 * 60 * 1000)
        pendingEmailConfirmation = true

        const resend = getResendClient()
        await resend.emails.send({
          from: process.env.AUTH_EMAIL,
          to: email.trim(),
          subject: "Confirm your new email address",
          html: renderOtpEmail(otp),
        })
        await resend.emails.send({
          from: process.env.AUTH_EMAIL,
          to: currentUser.email,
          subject: "Email change requested on your VenloRent account",
          html: renderEmailChangeAlertEmail(email.trim()),
        })
      }
      // If email === current email, nothing to do — it's already correct, skip silently.
    }

    if (req.file?.path) {
      if (currentUser?.avatar) {
        const publicId = currentUser.avatar.split("/").slice(-2).join("/").replace(/\.[^/.]+$/, "")
        await cloudinary.uploader.destroy(publicId).catch(() => {})
      }
      updateData.avatar = req.file.path
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ message: "No changes submitted" })
    }

    const updatedUser = await User.findByIdAndUpdate(userId, updateData, {
      new: true,
      runValidators: true,
    }).select("-password -otp -otpExpires -resetPasswordToken -resetPasswordExpires -pendingEmailOtp")

    return res.status(200).json({
      message: pendingEmailConfirmation
        ? "Account updated. Confirm your new email to complete the change."
        : "Account updated successfully",
      success: true,
      pendingEmailConfirmation,
      user: updatedUser,
    })
  } catch (error) {
    if (req.file?.filename) await cloudinary.uploader.destroy(req.file.filename).catch(() => {})
    return res.status(500).json({ message: "Failed to edit account", error: error.message })
  }
})

router.post("/confirm-email-change", authMiddleware, async (req, res) => {
  const { otp } = req.body
  const user = await User.findById(req.user.id).select("-password -otp -otpExpires")

  if (!user.pendingEmail) {
    return res.status(400).json({ message: "No pending email change" })
  }
  if (Date.now() > user.pendingEmailOtpExpires) return res.status(400).json({ message: "OTP expired" })
    
  if (user.pendingEmailOtp !== otp) {
    return res.status(400).json({ message: "Invalid code" })
  }

  user.email = user.pendingEmail
  user.emailVerified = true
  user.pendingEmail = null
  user.pendingEmailOtp = null
  user.pendingEmailOtpExpires = null
  await user.save()

  return res.status(200).json({ success: true, message: "Email updated" })
})

router.post("/resend-email-change-otp", authMiddleware, otpLimiter, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("pendingEmail")
    if (!user?.pendingEmail) {
      return res.status(400).json({ message: "No pending email change found" })
    }

    const otp = crypto.randomInt(100000, 999999).toString()
    user.pendingEmailOtp = otp
    user.pendingEmailOtpExpires = new Date(Date.now() + 10 * 60 * 1000)
    await user.save()

    const resend = getResendClient()
    await resend.emails.send({
      from: process.env.AUTH_EMAIL,
      to: user.pendingEmail,
      subject: "Confirm your new email address",
      html: renderOtpEmail(otp),
    })

    return res.status(200).json({ success: true, message: "New code sent" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to resend code", error: error.message })
  }
})

// Agent-only payout details update.
router.patch("/payment-details", authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.id
    const user = await User.findById(userId).select("role payoutDetails")

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    if (user.role !== "agent") {
      return res.status(403).json({ message: "Only agents can manage payment details" })
    }

    const {
      bankName = "",
      accountName = "",
      accountNumber = "",
      bankCode = "",
      payoutMethod = "bank_transfer",
    } = req.body

    const trimmedBankName = bankName.toString().trim()
    const trimmedAccountName = accountName.toString().trim()
    const trimmedAccountNumber = accountNumber.toString().trim()
    const trimmedBankCode = bankCode ? bankCode.toString().trim() : ""
    const normalizedMethod = payoutMethod.toString().trim().toLowerCase()

    const errors = {}
    if (!trimmedBankName) errors.bankName = "Bank name is required"
    if (!trimmedAccountName) errors.accountName = "Account name is required"
    if (!trimmedAccountNumber) errors.accountNumber = "Account number is required"
    else if (!/^\d{8,14}$/.test(trimmedAccountNumber)) errors.accountNumber = "Account number must be 8-14 digits"

    const allowedMethods = new Set(["bank_transfer", "wallet", "other"])
    if (!allowedMethods.has(normalizedMethod)) {
      errors.payoutMethod = "Invalid payout method"
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ message: "Validation failed", errors })
    }

    user.payoutDetails = {
      bankName: trimmedBankName,
      accountName: trimmedAccountName,
      accountNumber: trimmedAccountNumber,
      bankCode: trimmedBankCode,
      payoutMethod: normalizedMethod,
      verified: false,
      updatedAt: new Date(),
    }

    await user.save()

    const updatedUser = await User.findById(userId).select("-password -otp -otpExpires -resetPasswordToken -resetPasswordExpires")

    return res.status(200).json({
      success: true,
      message: "Payment details updated successfully",
      user: updatedUser,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update payment details",
      error: error.message,
    })
  }
})

/*==================================================
  KYC submission route
  ==================================================*/
// Receives business info + 1 multipart file from KycFlow.
// Expected payload shape:
// - text fields: businessName, officeAddress, yearsExperience
// - file fields: addressProof
router.post("/auth/kyc/submit-documents", authMiddleware, kycUploadMiddleware, async (req, res) => {
  try {
    const { businessName, officeAddress, yearsExperience } = req.body
    const validExperienceValues = new Set(["0-1", "1-3", "3-5", "5-10", "10+"])

    // Pull uploaded files out of multipart payload.
    // Multer uses arrays because each field can accept multiple files.
    //const idDocument = req.files?.idDocument?.[0]
    const addressProof = req.files?.addressProof?.[0]

    // Validate required text fields.
    if (!businessName?.trim() || !officeAddress?.trim() || !yearsExperience) {
      return res.status(400).json({
        message: "businessName, officeAddress and yearsExperience are required",
      })
    }

    // Keep accepted values synchronized with frontend dropdown options.
    if (!validExperienceValues.has(yearsExperience)) {
      return res.status(400).json({ message: "Invalid Years of Experience value" })
    }

    // Validate required upload fields.
    if (!addressProof) {
      return res.status(400).json({
        message: "Proof of Business file is required",
      })
    }

    // Guard against duplicate submissions.
    // We block if a submission is already active (submitted/in_review) or already verified to prevent unnecessary re-submits.
    const existing = await KycSubmission.findOne({
      user: req.user.id,
      status: { $in: ["submitted", "in_review", "verified"] },
    })
    if (existing) {
      const message = existing.status === "verified"
        ? "KYC already verified"
        : "A KYC submission is already in progress"
      return res.status(409).json({ message })
    }

    // Persist one KYC submission record.
    // For now we store document metadata only. File binary is intentionally not stored in MongoDB.
    const submission = await KycSubmission.create({
      user: req.user.id,
      businessName: businessName.trim(),
      officeAddress: officeAddress.trim(),
      yearsExperience,
      addressProof: {
        originalName: addressProof.originalname,
        mimeType: addressProof.mimetype,
        size: addressProof.size,
        url: addressProof.path || "",
        publicId: addressProof.filename || "",
        resourceType: addressProof.resource_type || "",
      },
      status: "submitted",
    })

    // Update user summary fields so the app can gate features quickly.
    // This avoids scanning KycSubmission for every auth check or UI render.
    await User.findByIdAndUpdate(
      req.user.id,
      {
        kycStatus: "submitted",
        kycCurrentSubmission: submission._id,
      },
      { new: false }
    )

    // ================================================================
    // DIDIT Session Creation:
    //=================================================================
    const diditResponse = await axios.post(
      "https://verification.didit.me/v3/session/",  // Didit's actual API endpoint, https://verify.didit.me/u/K78Tz2mgSKyDrskQp_O0hQ
      {
        workflow_id: process.env.DIDIT_WORKFLOW_ID,       // Workflow ID from Didit console
        callback: process.env.DIDIT_CALLBACK_URL,         // Redirect user to this after KYC completion 
        vendor_data: submission._id.toString(),            // Internal ID — Didit echoes this back in the webhook so we know which user finished
      },
      {
        headers: {
          "x-api-key": process.env.DIDIT_API_KEY,         // API key from Didit console
          "Content-Type": "application/json",
        },
      }
    )

    console.log("Didit response:", JSON.stringify(diditResponse.data, null, 2)) // Log the full response for debugging, remove in production

    const { url: verification_url, session_id } = diditResponse.data

    // Guard for missing URL 
    if (!verification_url) {
      return res.status(502).json({
        message: "Didit session created but no verification URL was returned",
        diditResponse: diditResponse.data,  // helpful for debugging, remove in production
      })
    }

    // Save the real URL and session ID to your submission record
    submission.diditUrl = verification_url
    submission.diditSessionId = session_id  // important: needed to match webhook callbacks
    await submission.save()

    return res.status(201).json({
      success: true,
      message: "KYC documents submitted successfully",
      diditUrl: verification_url,   // Didit URL is returned to FE for user's next step in verification flow
      kycSubmission: {
        id: submission._id,
        status: submission.status,
        submittedAt: submission.submittedAt,
        addressProofUrl: submission.addressProof.url,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to submit KYC documents",
      error: error.message,
    })
  }
})

// ==================================================
//  Didit webhook endpoint to receive KYC verification results
// ==================================================

router.post("/auth/kyc/didit-webhook",  
  async (req, res) => {
    try {
      const signature = req.headers["x-signature-v2"]
      const timestamp = req.headers["x-timestamp"]

      if (!signature || !timestamp) {
        return res.status(401).json({ message: "Missing signature headers" })
      }

      const ts = Number.parseInt(timestamp, 10)
      if (!Number.isFinite(ts)) {
        return res.status(401).json({ message: "Invalid timestamp" })
      }

      // Reject stale requests (older than 5 minutes)
      const currentTime = Math.floor(Date.now() / 1000)
      if (Math.abs(currentTime - ts) > 300) {
        return res.status(401).json({message: "Request too old" })
      }

      // Verify the signature using your webhook secret
      const expectedSig = crypto
        .createHmac("sha256", process.env.DIDIT_WEBHOOK_SECRET)
        .update(req.body)           // req.body is the raw Buffer here
        .digest("hex")

      const expectedBuf = Buffer.from(expectedSig, "hex")
      const receivedBuf = Buffer.from(signature, "hex")

      if (expectedBuf.length !== receivedBuf.length) {
        return res.status(401).json({ message: "Invalid signature" })
      }

      if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
        return res.status(401).json({ message: "Invalid signature" })
      }

      // Parse and handle the payload
      const payload = JSON.parse(req.body.toString("utf-8"))
      const { status, vendor_data } = payload
      // vendor_data is the submission._id passed when creating the session

      const statusMap = {
        "Approved":  "verified",
        "Declined":  "rejected",
        "In Review": "in_review",
        "In Progress": "in_review",
        "Abandoned": "rejected",
        "Expired":   "rejected",
      }
      const newStatus = statusMap[status] || "in_review"

      // Find submission by _id (vendor_data)
      const submission = await KycSubmission.findById(vendor_data)
      if (!submission) {
        console.error(`Webhook: no submission found for vendor_data=${vendor_data}`)
        return res.status(200).json({ received: true })
      }

      // Update submission status
      submission.status = newStatus
      await submission.save()


      // Update user's kycStatus on User and Submission Schema
      await User.findByIdAndUpdate(submission.user, {
        kycStatus: newStatus,
        ...(newStatus === "verified" ? { kycVerifiedAt: new Date() } : {}),
      })
      await notify({
        recipient: submission.user,
        sender: null,              // system notification — no sender
        type: "kyc_update",
        snapshot: {
          title: newStatus === "verified"
            ? "Your KYC verification was approved"
            : newStatus === "rejected"
              ? "Your KYC submission was declined"
              : "Your KYC submission is under review",
        },
      })
      //===================================================
      //Incase we plan to update just the Submission status 
      //and leave the user kycStatus for manual update...
      //We'll use the commented code below
      //==============================

      /**
      if (newStatus === "verified") {
        await User.findByIdAndUpdate(submission.user, {
          kycStatus: "verified",
          kycVerifiedAt: new Date(),
        })
      }
      */
      return res.status(200).json({ received: true })
    } catch (err) {
      console.error("Webhook error:", err.message)
      return res.status(200).json({ message: "Webhook handling failed" })
    }
  }
)

router.patch("/onboarding", authMiddleware, async (req, res) => {
  try {
    const { onboarding } = req.body
    if (!onboarding) {
      return res.status(400).json({ message: "onboarding payload is required" })
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      {
        onboarding: {
          ...onboarding,
          completedAt: new Date(),
        },
      },
      { new: true, runValidators: true }
    ).select("-password -otp -otpExpires -resetPasswordToken -resetPasswordExpires")

    if (!updatedUser) return res.status(404).json({ message: "User not found" })

    return res.status(200).json({ success: true, user: updatedUser })
  } catch (error) {
    return res.status(500).json({ message: "Failed to save onboarding preferences", error: error.message })
  }
})

router.get("/feed", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("onboarding role")
    const { page = 1, limit = 20 } = req.query
    const safeLimit = Math.min(Number(limit) || 20, 50)
    const safePage = Math.max(Number(page) || 1, 1)

    const baseQuery = {
      status: "available",
      $or: [{ moderationStatus: "approved" }, { moderationStatus: { $exists: false } }],
    }

    // No onboarding data (skipped, or an agent account) — fall back to the plain reverse-chronological feed.
    if (!user?.onboarding || user.onboarding.skipped || !user.onboarding.category) {
      const items = await Property.find(baseQuery)
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .populate("owner", "fullName username avatar kycStatus plan")
      return res.status(200).json({ success: true, items, personalized: false })
    }

    // Pull a bounded candidate pool (cap this — don't score your entire listings table every request).
    const candidates = await Property.find(baseQuery)
      .sort({ createdAt: -1 })
      .limit(300) // scoring window — tune based on your actual listing volume
      .populate("owner", "fullName username avatar kycStatus plan")
      .lean()

    const scored = candidates
      .map((property) => ({ property, score: scoreProperty(property, user.onboarding) }))
      .sort((a, b) => b.score - a.score || new Date(b.property.createdAt) - new Date(a.property.createdAt))

    const start = (safePage - 1) * safeLimit
    const pageItems = scored.slice(start, start + safeLimit).map((s) => s.property)

    return res.status(200).json({ success: true, items: pageItems, personalized: true })
  } catch (error) {
    return res.status(500).json({ message: "Failed to build feed", error: error.message })
  }
})

router.get("/agent-feed", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("onboarding role kycStatus")

    if (user.role !== "agent") {
      return res.status(403).json({ message: "This feed is only available to agent accounts" })
    }

    await expireOverdueRequests()

    const [myListings, matchedRequests, marketListings] = await Promise.all([
      // ─── 1. Their own listings' health ───
      Property.find({ owner: req.user.id })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),

      // ─── 2. Requests matching what they list ───
      Request.find({
        status: "open",
        $or: [{ moderationStatus: "approved" }, { moderationStatus: { $exists: false } }],
      })
        .sort({ createdAt: -1 })
        .limit(300)
        .populate("requester", "fullName username avatar plan kycStatus")
        .lean(),

      // ─── 3. Competitive/market awareness — other agents' listings in the same category/location ───
      Property.find({
        owner: { $ne: req.user.id },
        status: "available",
        $or: [{ moderationStatus: "approved" }, { moderationStatus: { $exists: false } }],
      })
        .sort({ createdAt: -1 })
        .limit(300)
        .populate("owner", "fullName username avatar kycStatus plan")
        .lean(),
    ])

    // Score and rank the requests
    const scoredRequests = matchedRequests
      .map((request) => ({ request, score: scoreRequestForAgent(request, user.onboarding) }))
      .sort((a, b) => b.score - a.score || new Date(b.request.createdAt) - new Date(a.request.createdAt))
      .slice(0, 20)
      .map((s) => s.request)

    // Score and rank market listings against the agent's own stated locations/property types
    const scoredMarket = marketListings
      .map((property) => ({ property, score: scoreMarketListingForAgent(property, user.onboarding) }))
      .sort((a, b) => b.score - a.score || new Date(b.property.createdAt) - new Date(a.property.createdAt))
      .slice(0, 20)
      .map((s) => s.property)

    // Flag listings needing attention: low engagement, or pending actions
    const myListingsWithFlags = myListings.map((p) => ({
      ...p,
      needsAttention:
        (p.likeCount || 0) === 0 &&
        (p.commentCount || 0) === 0 &&
        new Date(p.createdAt).getTime() < Date.now() - 7 * 24 * 60 * 60 * 1000, // stale with no engagement after a week
      moderationFlag: p.moderationStatus && p.moderationStatus !== "approved",
    }))

    return res.status(200).json({
      success: true,
      myListings: myListingsWithFlags,
      matchedRequests: scoredRequests,
      marketListings: scoredMarket,
      personalized: !!user.onboarding && !user.onboarding.skipped,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to build agent feed", error: error.message })
  }
})
/*==================================================
  Bachs: Billing and subscription routes
  ==================================================*/
router.post('/billing/checkout-session', authMiddleware, async (req, res) => {
  try {
    const { plan } = req.body
    const product = PLAN_PRODUCTS[plan]
    if (!product) {
      return res.status(400).json({ message: 'Invalid plan selected' })
    }

    const user = await User.findById(req.user.id)
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (user.subscription?.status === 'active') {
      return res.status(409).json({
        message: 'You already have an active subscription. Use "Manage billing" to change plans.',
      })
    }

    const customerId = await getOrCreateBachsCustomer(user)

    // Bachs creates subscriptions when checkout completes for a recurring
    // catalog product. The current REST API expects product_cart and returns
    // checkout_url; the previous SDK-shaped payload used obsolete fields.
    const session = await bachs.checkoutSessions.create(
      {
        customer: { customer_id: customerId },
        product_cart: [{ product_id: product, quantity: 1 }],
        billing_currency: 'NGN',
        metadata: { plan, user_id: String(user._id) },
        success_url: `${process.env.APP_URL}/account/subscription?status=success`,
        cancel_url: `${process.env.APP_URL}/account/subscription?status=cancelled`,
      },
      {
        // Collapse accidental double-clicks while allowing a later new attempt.
        idempotencyKey: `subscription-${user._id}-${plan}-${Math.floor(Date.now() / 600000)}`,
      }
    )

    return res.status(200).json({ success: true, checkoutUrl: session.checkout_url })
  } catch (error) {
    return res.status(500).json({ message: 'Failed to start checkout', error: error.message })
  }
})

/*===================================================
  Bachs webhook endpoint for subscription events
  ===================================================*/ 
router.post('/billing/webhook', async (req, res) => {
  try {
    const timestampHeader = req.headers['x-bachs-timestamp']
    const signatureHeader = req.headers['x-bachs-signature']
    if (!timestampHeader || !signatureHeader) {
      return res.status(401).json({ message: 'Missing signature headers' })
    }

    const isValid = verifyBachsSignature(req.body, process.env.BACHS_WEBHOOK_SECRET, timestampHeader, signatureHeader)
    if (!isValid) {
      return res.status(401).json({ message: 'Invalid signature' })
    }

    const event = JSON.parse(req.body.toString('utf-8'))

    //Dedupe — at-least-once delivery per Bachs docs
    try {
      await ProcessedWebhookEvent.create({ eventId: event.id, type: event.type })
    } catch (err) {
      if (err.code === 11000) return res.status(200).json({ received: true, duplicate: true })
      throw err
    }

    switch (event.type) {
      case 'subscription.created': // Previous event names kept for compatibility.
      case 'subscription.updated':
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const sub = event.data
        const resolvedPlan = sub.metadata?.plan || PRODUCT_TO_PLAN[sub.product] || 'free'

        // { new: false } returns the doc as it was BEFORE this update —
        // that's what lets us tell "renewal sync" apart from "actual upgrade."
        const previousUser = await User.findOneAndUpdate(
          { bachsCustomerId: sub.customer },
          {
            plan: resolvedPlan,
            'subscription.id': sub.id,
            'subscription.status': sub.status,
            'subscription.productId': sub.product,
            'subscription.currentPeriodEnd': sub.current_period_end,
          },
          { new: false }
        )
        let subscriptionDoc = null;
        if (previousUser) {
          // Upsert on bachsSubscriptionId — safe against duplicate/retried webhook deliveries.
          subscriptionDoc = await Subscription.findOneAndUpdate(
            { bachsSubscriptionId: sub.id },
            {
              user: previousUser._id,
              plan: resolvedPlan,
              bachsSubscriptionId: sub.id,
              bachsCustomerId: sub.customer,
              bachsProductId: sub.product,
              providerStatus: sub.status,
              status: sub.status === 'active' ? 'active' : 'inactive', // adjust once real status vocab is confirmed
              currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000) : null, // confirm unit: seconds vs ms vs ISO string
            },
            { upsert: true, new: true }
          )
        }

        const planActuallyChanged = previousUser && previousUser.plan !== resolvedPlan

        if (planActuallyChanged && resolvedPlan !== 'free' && subscriptionDoc) {
          await SubscriptionPayment.create({
            user: previousUser._id,
            subscription: subscriptionDoc._id, // from the Subscription upsert above
            bachsCustomerId: sub.customer,
            bachsSubscriptionId: sub.id,
            bachsEventId: event.id,
            amount: sub.amount ?? 0, // still unconfirmed field — same caveat as before
            plan: resolvedPlan,
            status: sub.status,
          })
          try {
            const resend = getResendClient()
            await resend.emails.send({
              from: process.env.AUTH_EMAIL,
              to: previousUser.email,
              subject: `You're now on the ${toTitleCase(resolvedPlan)} plan`,
              html: renderSubscriptionConfirmedEmail({
                fullName: previousUser.fullName,
                plan: resolvedPlan,
                // price is optional — only pass it if you already have it handy on `sub`
              }),
            })
          } catch (emailError) {
            console.error('Failed to send subscription confirmation email:', emailError.message)
          }

          await notify({
            recipient: previousUser._id,
            sender: null,
            type: 'subscription_upgraded',
            snapshot: { title: `Upgraded to ${toTitleCase(resolvedPlan)}` },
          })
        }
        break
      }
      case 'subscription.canceled':
      case 'subscription.deleted':
      case 'customer.subscription.deleted': {
        const sub = event.data
        await User.findOneAndUpdate(
          { bachsCustomerId: sub.customer },
          { plan: 'free', 'subscription.status': 'canceled' }
        )

        // Mirror the cancellation onto the dedicated Subscription document too —
        // without this, Subscription.status stays "active" forever, since only
        // User ever learned about the cancellation.
        await Subscription.findOneAndUpdate(
          { bachsSubscriptionId: sub.id },
          {
            status: 'inactive',
            cancelledAt: new Date(),
          }
        )
        break
      }
      default:
        console.warn(`Unhandled Bachs webhook event: ${event.type}`)
        break
    }

    return res.status(200).json({ received: true })
  } catch (err) {
    console.error('Bachs webhook error:', err.message)
    return res.status(200).json({ received: true })
  }
})

/*===================================================
  Bachs billing management and cancellation
  ==================================================*/
router.post('/billing/portal-session', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
    if (!user?.bachsCustomerId) {
      return res.status(400).json({ message: 'No billing profile found for this account' })
    }

    const portalSession = await bachs.customerSessions.create(user.bachsCustomerId)

    return res.status(200).json({ success: true, portalUrl: portalSession.url })
  } catch (error) {
    return res.status(500).json({ message: 'Failed to open billing portal', error: error.message })
  }
})

/*=======================================================================
  Bachs Plan and Price Fetching from Bachs Dasboard instead of Hardcoding
  =======================================================================*/
router.get('/billing/plans', async (req, res) => {
  try {
    const plans = await getPlanPricing()
    return res.status(200).json({ success: true, plans })
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch plans', error: error.message })
  }
})

/*===================================================
  Property routes and other property related endpoints
  ===================================================*/

// Create a new property (protected)
router.post("/create-listing", authMiddleware, listingUploadMiddleware, async (req, res) => {
  try {
    const {
      title,
      description,
      listing_type, //whether rent, sale or short-time
      property_type, //type of property, formally category
      bedrooms, //optional
      commission,
      amount,
      //currency = "NGN",
      location = {},
      media = [],
      features = [],
      status = "available",
    } = req.body

    const validationErrors = {}
    if (!title.trim()) validationErrors.title = "Title is required"
    if (!description.trim()) validationErrors.description = "Description is required"
    if (!property_type.trim()) validationErrors.property_type = "Property type is required"
    if (!listing_type.trim()) validationErrors.listing_type = "Listing type is required"
    if (!amount || isNaN(amount)) validationErrors.amount = "Valid amount is required"
    if (!location?.state.trim()) validationErrors["location?.state"] = "State is required"
    if (!location?.town.trim()) validationErrors["location?.town"] = "Town is required"
    if (title.length > 100) validationErrors.title = "Title cannot exceed 100 characters"
    if (description.length > 1000) validationErrors.description = "Description cannot exceed 1000 characters"
    if (!["rent", "sale", "shortlet"].includes(listing_type)) validationErrors.listing_type = "Invalid listing type"
    //if (!["apartment", "flat", "self-contained", "duplex", "shop", "office", "conference-room"].includes(property_type)) validationErrors.property_type = "Invalid property type"
    const ALLOWED_PROPERTY_TYPES = Property.schema.path("property_type").enumValues
    if (!ALLOWED_PROPERTY_TYPES.includes(property_type)) {
      validationErrors.property_type = "Invalid property type"
    }
    // Normalize features: accept array, JSON string, or comma-separated string.
    const normalizedFeatures = (() => {
      if (Array.isArray(features)) return features
      if (typeof features === "string") {
        const trimmed = features.trim()
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          try {
            const parsed = JSON.parse(trimmed)
            return Array.isArray(parsed) ? parsed : [parsed]
          } catch (err) {
            // fall through to comma split
          }
        }
        return trimmed.split(",").map((s) => s.trim()).filter(Boolean)
      }
      return []
    })()

    if (normalizedFeatures.length > 10) validationErrors.features = "Maximum 10 features allowed"
    
    const ALLOWED_BEDROOMS = ["1", "2", "3", "4+"]
    const normalizedAmount = Number(amount)

    if (normalizedAmount <= 0) validationErrors.amount = "Amount must be greater than zero"
    if (bedrooms && !ALLOWED_BEDROOMS.includes(bedrooms)) validationErrors.bedrooms = "Invalid bedrooms value"
    
      if (Object.keys(validationErrors).length > 0) {
      return res.status(400).json({ message: "Validation failed", errors: validationErrors })
    }

    const mediaItems = (req.files || []).map((f) => (
      {
        url: f.path || "",
        publicId: f.filename || "",
        originalName: f.originalname || "",
        mimeType: f.mimetype || "",
        size: f.size || 0,
        resourceType: f.resource_type || "",
      })
    )

    if (mediaItems.length === 0) {
      return res.status(400).json({ message: "At least one media file is required" })
    }

    if (mediaItems.length > 5) {
      return res.status(400).json({ message: "Maximum 5 media files allowed" })
    }

    // Check user eligibility to post (e.g., KYC verified, not blocked, etc.)
    const user = await User.findById(req.user.id).select("kycStatus")
    if (!user || user.kycStatus !== "verified") {
      return res.status(403).json({ message: "Only verified agents can create listings" })
    }

    // Check if user payout details are filled
    if (!hasCompletePayoutDetails(user.payoutDetails)) {
      return res.status(403).json({
        message: "Complete your payment details before creating a listing",
      })
    }

    // Step 1: Pre-publish moderation checks.
    const moderation = checkContentModeration({ title, description })

    // Duplicate detection (same owner, same category/address/amount within 24h).
    const duplicate = await Property.findOne({
      owner: req.user.id,
      property_type: property_type,
      location: { state: location.state, town: location.town },
      amount: normalizedAmount,
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    })

    let moderationStatus = "approved"
    const moderationReasons = []

    if (moderation.isBlocked) {
      moderationStatus = "rejected"
      moderationReasons.push(...moderation.reasons)
    } else if (duplicate) {
      moderationStatus = "flagged"
      moderationReasons.push("Possible duplicate listing in last 24h")
    }

    const property = await Property.create({
      owner: req.user.id,
      title: title.trim(),
      description: description.trim(),
      listing_type,
      property_type,
      bedrooms,
      amount: normalizedAmount,
      location:{
        town: location.town,
        state: location.state, 
      },
      media: mediaItems,
      status,
      features: normalizedFeatures,
      commission,
      // These fields are used by moderation flow.
      moderationStatus,
      moderationReasons,
    })

    property.publicSlug = `${slugify([property.title, property.location?.town, property.location?.state].filter(Boolean).join("-"))}-${property._id.toString().slice(-8)}`
    await property.save()

    return res.status(201).json({
      success: true,
      message: "Property created",
      property,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to create property", error: error.message })
  }
})

// Public SEO-friendly listing detail. Only approved, currently available
// listings are exposed, and the response contains no private order data.
router.get("/public/listings/:slug", async (req, res) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase()
    const objectIdMatch = /^[a-f0-9]{24}$/i.test(slug) ? { _id: slug } : null
    const property = await Property.findOne({
      $and: [
        objectIdMatch ? { $or: [{ publicSlug: slug }, objectIdMatch] } : { publicSlug: slug },
        { $or: [{ moderationStatus: "approved" }, { moderationStatus: { $exists: false } }] },
      ],
      status: "available",
    }).select("_id publicSlug title description listing_type property_type bedrooms amount currency location media status features commission owner createdAt updatedAt")
      .populate("owner", "fullName username avatar kycStatus plan")
      .lean()

    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }

    return res.status(200).json({ success: true, property })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch public listing", error: error.message })
  }
})

// List properties (public)
router.get("/properties", async (req, res) => {
  try {
    // Optional auth: allow likedByMe without forcing login.
    let userId = null
    const authHeader = req.headers.authorization || ""
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1]
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        userId = decoded?.id || null
      } catch (err) {
        // Ignore invalid token for public listing fetch.
        userId = null
      }
    }

    const { category, status, minAmount, maxAmount, page = 1, limit = 20 } = req.query

    // Show approved properties
    const query = {
      $or: [
        { moderationStatus: "approved" },
        { moderationStatus: { $exists: false } },
      ],
    }

    if (category) query.category = category
    if (status && status !== "all") {
      query.status = status
    } else if (!status) {
      // Feed should never surface rented / archived / reserved properties.
      query.status = "available" //Only available properties are shown in feed by default.
    }

    if (minAmount || maxAmount) {
      query.amount = {}
      if (minAmount) query.amount.$gte = Number(minAmount)
      if (maxAmount) query.amount.$lte = Number(maxAmount)
    }

    const safeLimit = Math.min(Number(limit) || 20, 50)
    const safePage = Math.max(Number(page) || 1, 1)
    const skip = (safePage - 1) * safeLimit

    const [items, total] = await Promise.all([
      Property.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .populate("owner", "fullName username avatar kycStatus plan"),
      Property.countDocuments(query),
    ])

    let bookmarkedSet = new Set()
    if (userId && items.length > 0) {
      const bookmarks = await Bookmark.find({
        user: userId,
        targetType: "Property",
        targetId: { $in: items.map((item) => item._id) },
      }).select("targetId")
      bookmarkedSet = new Set(bookmarks.map((b) => b.targetId.toString()))
    }

    const enrichedItems = items.map((item) => {
      const obj = item.toObject()
      return {
        ...obj,
        likedByMe: userId ? item.likes.some((id) => id.equals(userId)) : false,
        bookmarkedByMe: userId ? bookmarkedSet.has(item._id.toString()) : false,
      }
    })

    return res.status(200).json({
      success: true,
      page: safePage,
      limit: safeLimit,
      total,
      items: enrichedItems,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch properties", error: error.message })
  }
})

// ==================================================
// Agent listings (for attaching to request responses)
// ==================================================
router.get("/my-listings", authMiddleware, async (req, res) => {
  try {
    const items = await Property.find({ owner: req.user.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select("title amount location media listing_type property_type")

    return res.status(200).json({ success: true, items })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch listings", error: error.message })
  }
})

// Get a single property by id (public)
router.get("/properties/:id", async (req, res) => {
  try {
    const property = await Property.findById(req.params.id).populate("owner", "fullName username avatar kycStatus plan")

    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }

    if (property.owner.toString() !== req.user.id) {
      return res.status(403).json({ message: "You can only delete your own listings" })
    }

    // Hide non-approved properties from public view, unless moderation field is not yet defined.
    if (property.moderationStatus && property.moderationStatus !== "approved") {
      return res.status(404).json({ message: "Property not found" })
    }

    return res.status(200).json({ success: true, property })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch property", error: error.message })
  }
})

// ==================================================
// Property comments
// ==================================================

// List comments for a property (public)
router.get("/properties/:id/comments", async (req, res) => {
  try {
    // Optional auth: allow likedByMe without forcing login.
    let userId = null
    const authHeader = req.headers.authorization || ""
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1]
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        userId = decoded?.id || null
      } catch (err) {
        userId = null
      }
    }

    const comments = await Comment.find({
      property: req.params.id,
      status: "active",
    })
      .sort({ createdAt: -1 })
      .populate("author", "fullName username avatar role plan kycStatus")

    const items = comments.map((item) => ({
      ...item.toObject(),
      likedByMe: userId ? item.likes.some((id) => id.equals(userId)) : false,
    }))

    return res.status(200).json({ success: true, items })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch comments", error: error.message })
  }
})

// Create a comment for a property (protected)
router.post("/properties/:id/comments", authMiddleware, async (req, res) => {
  try {
    const text = req.body?.text?.toString().trim()
    if (!text){
      return res.status(400).json({ message: "Comment text is required" })
    }

    const property = await Property.findById(req.params.id).select("_id owner title media amount location")
    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }

    const comment = await Comment.create({
      property: property._id,
      author: req.user.id,
      text,
    })

    // Increment cached comment count for fast feed display.
    await Property.updateOne({ _id: property._id }, { $inc: { commentCount: 1 } })

    await notify({// Send notification to property owner about new comment.
      recipient:  property.owner,   // property.owner must be selected — add it to the findById select
      sender:     req.user.id,
      type:       "comment",
      targetType: "Property",
      targetId:   property._id,
      snapshot:   propertySnapshot(property),
    })

    const populated = await comment.populate("author", "fullName username avatar plan kycStatus")

    return res.status(201).json({ success: true, comment: populated })
  } catch (error) {
    return res.status(500).json({ message: "Failed to create comment", error: error.message })
  }
})

// POST /properties/:id/report
router.post("/properties/:id/report", authMiddleware, async (req, res) => {
  try {
    const { reason, details = "" } = req.body

    const validReasons = ["spam", "fraud", "harassment", "fake_listing", "inappropriate_content", "other"]
    if (!reason || !validReasons.includes(reason)) {
      return res.status(400).json({ message: "A valid report reason is required" })
    }

    if (details && details.length > 300) {
      return res.status(400).json({ message: "Report details exceed the maximum length of 300 characters" })
    }

    const property = await Property.findById(req.params.id).select("owner reportsCount moderationStatus moderationReasons")
    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }

    if (property.owner.toString() === req.user.id) {
      return res.status(400).json({ message: "You cannot report your own listing" })
    }

    const alreadyReported = await Report.exists({
      reporter: req.user.id,
      targetType: "property",
      targetId: property._id,
    })

    if (alreadyReported) {
      return res.status(409).json({ message: "You have already reported this listing" })
    }
    
    await Report.create({
      reporter: req.user.id,
      targetType: "property",
      targetId: property._id,
      reason,
      details: details.toString().trim().slice(0, 300),
    })

    property.reportsCount = Number(property.reportsCount || 0) + 1

    if (property.reportsCount >= 5 && property.moderationStatus === "approved") {
      property.moderationStatus = "flagged"
      property.moderationReasons = [
        ...(property.moderationReasons || []),
        "Auto-flagged due to user reports",
      ]
    }

    await property.save()

    return res.status(200).json({ success: true, message: "Report submitted" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to submit report", error: error.message })
  }
})

// Toggle bookmark on a property (expects { bookmarked: true/false })
router.post("/properties/:id/bookmark", authMiddleware, async (req, res) => {
  try {
    const { bookmarked } = req.body

    const property = await Property.findById(req.params.id).select("_id")
    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }

    if (bookmarked) {
      // Create bookmark if it does not exist.
      await Bookmark.updateOne(
        { user: req.user.id, targetType: "Property", targetId: property._id },
        { $setOnInsert: { user: req.user.id, targetType: "Property", targetId: property._id } },
        { upsert: true }
      )
    } else {
      // Remove bookmark if it exists.
      await Bookmark.deleteOne({
        user: req.user.id,
        targetType: "Property",
        targetId: property._id,
      })
    }

    return res.status(200).json({ success: true, bookmarked: !!bookmarked })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update property bookmark",
      error: error.message,
    })
  }
})

/*===================================================
  Request routes
  ===================================================*/

// Create a new request (protected)
router.post("/create-request", authMiddleware, async (req, res) => {
  try {
    const {
      description,
      category = "",
      location = {},
      budget = "",
    } = req.body

    if (!description || !description.toString().trim()) {
      return res.status(400).json({ message: "description is required" })
    }
    if (description.length > 200) return res.status(400).json({message: "Maximum length for description is exceeded"})
    
    // Allow legacy string location or structured location object.
    const normalizedLocation = typeof location === "string"
      ? { state: "", town: "" }
      : {
          state: location.state || "",
          town: location.town || "",
        }

    // Requests stay active for 30 days, then the lifecycle helper marks them expired.
    const expiresAt = new Date(Date.now() + REQUEST_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    
    //Pre-publish banned-phrase check
    const moderation = checkContentModeration({ title: "", description: description.toString() })
    const request = await Request.create({
      requester: req.user.id,
      description: description.toString().trim(),
      category: category.toString().trim(),
      location: normalizedLocation,
      budget: budget.toString().trim(),
      expiresAt,
      status: "open",
      moderationStatus: moderation.isBlocked ? "rejected" : "approved",
      moderationReasons: moderation.reasons,
    })

    // Match the public-listing URL pattern while retaining ObjectId fallback
    // for requests created before public sharing was introduced.
    request.publicSlug = `${slugify([
      request.category || "property-request",
      request.location?.town,
      request.location?.state,
    ].filter(Boolean).join("-"))}-${request._id.toString().slice(-8)}`
    await request.save()

    if (moderation.isBlocked) {
      // it's created but held back from the public feed by the query filter below.
      return res.status(201).json({
        success: true,
        message: "Request contains banned keywords and is under review",
        request,
      })
    }

    return res.status(201).json({
      success: true,
      message: "Request created successfully",
      request,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to create request",
      error: error.message,
    })
  }
})

// Public request detail. The response intentionally exposes only request
// content, public activity totals, and the requester's public profile fields.
router.get("/public/requests/:slug", async (req, res) => {
  try {
    await expireOverdueRequests()

    const slug = String(req.params.slug || "").trim().toLowerCase()
    const objectIdMatch = /^[a-f0-9]{24}$/i.test(slug) ? { _id: slug } : null
    const request = await Request.findOne({
      $and: [
        objectIdMatch ? { $or: [{ publicSlug: slug }, objectIdMatch] } : { publicSlug: slug },
        {
          $or: [
            { moderationStatus: "approved" },
            { moderationStatus: { $exists: false } },
          ],
        },
      ],
      status: { $ne: "removed" },
    })
      .select("_id publicSlug description category location budget status expiresAt responseCount discussionCount requester createdAt updatedAt")
      .populate("requester", "fullName username avatar role plan kycStatus")
      .lean()

    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }

    // Use live collection counts so legacy or repaired data cannot display a
    // stale cached total on a publicly shared page.
    const [responseCount, discussionCount] = await Promise.all([
      RequestResponse.countDocuments({ request: request._id, status: "active" }),
      Discussion.countDocuments({ request: request._id, status: "active" }),
    ])

    return res.status(200).json({
      success: true,
      request: { ...request, responseCount, discussionCount },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch public request",
      error: error.message,
    })
  }
})

// List requests (public)
router.get("/requests", async (req, res) => {
  try {
    await expireOverdueRequests()

    // Optional auth: allow likedByMe without forcing login.
    let userId = null
    const authHeader = req.headers.authorization || ""
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1]
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        userId = decoded?.id || null
      } catch (err) {
        // Ignore invalid token for public request fetch.
        userId = null
      }
    }

    const { status, page = 1, limit = 20 } = req.query

    const query = {
      $or: [
        { moderationStatus: "approved" },
        { moderationStatus: { $exists: false } },
      ],
    }

    if (status && status !== "removed") {
      query.status = status
    } else if (!status) {
      query.status = { $ne: "removed" }
    }

    const safeLimit = Math.min(Number(limit) || 20, 50)
    const safePage = Math.max(Number(page) || 1, 1)
    const skip = (safePage - 1) * safeLimit

    const [items, total] = await Promise.all([
      Request.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .populate("requester", "fullName username avatar plan kycStatus"),
      Request.countDocuments(query),
    ])

    let bookmarkedSet = new Set()
    if (userId && items.length > 0) {
      const bookmarks = await Bookmark.find({
        user: userId,
        targetType: "Request",
        targetId: { $in: items.map((item) => item._id) },
      }).select("targetId")
      bookmarkedSet = new Set(bookmarks.map((b) => b.targetId.toString()))
    }

    const enrichedItems = items.map((item) => {
      const obj = item.toObject()
      return {
        ...obj,
        likedByMe: userId ? item.likes.some((id) => id.equals(userId)) : false,
        bookmarkedByMe: userId ? bookmarkedSet.has(item._id.toString()) : false,
      }
    })

    return res.status(200).json({
      success: true,
      page: safePage,
      limit: safeLimit,
      total,
      items: enrichedItems,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch requests", error: error.message })
  }
})

// ==================================================
// Request responses (agent offers)
// ==================================================

// List agent responses for a request (public)
router.get("/requests/:id/agent-responses", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Request not found" })
    }

    const request = await Request.findOne({
      _id: req.params.id,
      status: { $ne: "removed" },
      $or: [
        { moderationStatus: "approved" },
        { moderationStatus: { $exists: false } },
      ],
    }).select("_id")

    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }

    const responses = await RequestResponse.find({
      request: request._id,
      status: "active",
    })
      .sort({ createdAt: -1 })
      .populate("author", "fullName username avatar role plan kycStatus")

    return res.status(200).json({ success: true, items: responses })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch responses", error: error.message })
  }
})

// Create an agent response (protected, agent only)
router.post("/requests/:id/agent-responses", authMiddleware, async (req, res) => {
  try {
    await expireOverdueRequests()
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Request not found" })
    }

    const text = req.body?.text?.toString().trim()
    if (!text) {
      return res.status(400).json({ message: "Response text is required" })
    }

    const user = await User.findById(req.user.id).select("role kycStatus")
    if (!user || user.role !== "agent" || user.kycStatus !== "verified") {
      return res.status(403).json({ message: "Only verified agents can post responses" })
    }

    const request = await Request.findById(req.params.id).select("_id requester description budget location status expiresAt moderationStatus")
    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }
    if (request.moderationStatus && request.moderationStatus !== "approved") {
      return res.status(400).json({ message: "Request is not available for responses" })
    }
    if (request.status !== "open" || isRequestExpired(request)) {
      return res.status(400).json({ message: "Request is no longer active" })
    }

    let listingSnapshot
    const listingId = req.body?.listingSnapshot?.listingId

    if (listingId) {
      if (!mongoose.isValidObjectId(listingId)) {
        return res.status(400).json({ message: "Attached listing is invalid" })
      }

      const listing = await Property.findOne({
        _id: listingId,
        owner: req.user.id,
        status: "available",
        $or: [
          { moderationStatus: "approved" },
          { moderationStatus: { $exists: false } },
        ],
      }).select("_id publicSlug title amount location media")

      if (!listing) {
        return res.status(400).json({ message: "Attached listing is unavailable" })
      }

      listingSnapshot = {
        listingId: listing._id,
        title: listing.title,
        price: listing.amount ? `₦${Number(listing.amount).toLocaleString("en-NG")}` : "",
        location: [listing.location?.town, listing.location?.state].filter(Boolean).join(", "),
        image: typeof listing.media?.[0] === "string"
          ? listing.media[0]
          : listing.media?.[0]?.url || "",
      }
    }

    const response = await RequestResponse.create({
      request: request._id,
      author: req.user.id,
      text,
      listingSnapshot,
    })

    await notify({
      recipient: request.requester,
      sender: req.user.id,
      type: "response",
      targetType: "Request",
      targetId: request._id,
      snapshot: requestSnapshot(request),
    })

    // Increment cached response count for fast feed display.
    const updatedRequest = await Request.findByIdAndUpdate(
      request._id,
      { $inc: { responseCount: 1 } },
      { new: true }
    ).select("responseCount discussionCount")

    const populated = await response.populate("author", "fullName username avatar role plan kycStatus")

    return res.status(201).json({
      success: true,
      response: populated,
      counts: {
        responses: updatedRequest?.responseCount || 0,
        discussions: updatedRequest?.discussionCount || 0,
      },
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to create response", error: error.message })
  }
})

// ==================================================
// Request discussions (public thread)
// ==================================================

// List discussion comments for a request (public)
router.get("/requests/:id/discussions", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Request not found" })
    }

    const request = await Request.findOne({
      _id: req.params.id,
      status: { $ne: "removed" },
      $or: [
        { moderationStatus: "approved" },
        { moderationStatus: { $exists: false } },
      ],
    }).select("_id")

    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }

    // Optional auth: allow likedByMe without forcing login.
    let userId = null
    const authHeader = req.headers.authorization || ""
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1]
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        userId = decoded?.id || null
      } catch (err) {
        userId = null
      }
    }

    const comments = await Discussion.find({
      request: request._id,
      status: "active",
    })
      .sort({ createdAt: -1 })
      .populate("author", "fullName username avatar role plan kycStatus")

    const items = comments.map((item) => ({
      ...item.toObject(),
      likedByMe: userId ? item.likes.some((id) => id.equals(userId)) : false,
    }))

    return res.status(200).json({ success: true, items })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch discussion", error: error.message })
  }
})

// Create discussion comment (protected)
router.post("/requests/:id/discussions", authMiddleware, async (req, res) => {
  try {
    await expireOverdueRequests()
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Request not found" })
    }

    const text = req.body?.text?.toString().trim()
    if (!text) {
      return res.status(400).json({ message: "Comment text is required" })
    }

    const request = await Request.findById(req.params.id).select("_id requester status expiresAt description budget location moderationStatus")
    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }
    if (request.moderationStatus && request.moderationStatus !== "approved") {
      return res.status(400).json({ message: "Request is not available for discussion" })
    }
    // Guard both the stored status and the actual expiry timestamp.
    if (request.status !== "open" || isRequestExpired(request)) {
      return res.status(400).json({ message: "Request is no longer active" })
    }

    const comment = await Discussion.create({
      request: request._id,
      author: req.user.id,
      text,
    })
    // Notify the requester about new public discussion activity.
    await notify({
      recipient: request.requester,
      sender: req.user.id,
      type: "discussion",
      targetType: "Request",
      targetId: request._id,
      snapshot: requestSnapshot(request),
    })
    // Increment cached discussion count for fast feed display.
    const updatedRequest = await Request.findByIdAndUpdate(
      request._id,
      { $inc: { discussionCount: 1 } },
      { new: true }
    ).select("responseCount discussionCount")

    const populated = await comment.populate("author", "fullName username avatar role plan kycStatus")

    return res.status(201).json({
      success: true,
      comment: populated,
      counts: {
        responses: updatedRequest?.responseCount || 0,
        discussions: updatedRequest?.discussionCount || 0,
      },
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to create discussion comment", error: error.message })
  }
})

// ==================================================
// Orders
// ==================================================

// List orders for the current user (protected)
router.get("/orders", authMiddleware, async (req, res) => {
  try {
    try {
      await expireOverdueOrders()
    } catch (expireErr) {
      console.error("Failed to expire overdue orders:", expireErr)
    }

    const { status, role } = req.query

    const baseFilter =
      role === "buyer"
        ? { buyer: req.user.id }
        : role === "seller"
          ? { seller: req.user.id }
          : { $or: [{ buyer: req.user.id }, { seller: req.user.id }] }

    const query = { ...baseFilter }
    if (status) {
      query.status = status
    }

    const items = await Order.find(query)
      .sort({ createdAt: -1 })
      .populate("property", "title amount commission listing_type property_type location media")
      .populate("buyer", "fullName username avatar role kycStatus plan")
      .populate("seller", "fullName username avatar role kycStatus plan payoutDetails")

    return res.status(200).json({ success: true, items })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch orders", error: error.message })
  }
})

// Create a new order (protected)
router.post("/orders", authMiddleware, async (req, res) => {
  try {
    const { propertyId, note = "" } = req.body
    if (!propertyId) {
      return res.status(400).json({ message: "propertyId is required" })
    }

    await expireOverdueOrders()

    const property = await Property.findById(propertyId).select("owner amount commission listing_type status")
    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }
    if (property.owner.toString() === req.user.id) {
      return res.status(400).json({ message: "You cannot order your own listing" })
    }
    if (normalize(property.status) !== "available") {
      return res.status(409).json({ message: "Property is not available for a new order" })
    }

    const existingActiveOrder = await Order.exists({
      property: property._id,
      status: { $in: ["pending", "accepted"] },
      expiresAt: { $gt: new Date() },
    })
    if (existingActiveOrder) {
      return res.status(409).json({ message: "This property already has an active order" })
    }

    const expiresAt = new Date(Date.now() + ORDER_WINDOW_HOURS * 60 * 60 * 1000)

    const order = await Order.create({
      property: property._id,
      buyer: req.user.id,
      seller: property.owner,
      amount: Number(property.amount) || 0,
      note: note.toString().trim(),
      expiresAt,
    })

    await Property.findByIdAndUpdate(property._id, { status: "reserved" })

    await notify({// Send notification to seller about new order.
      recipient: property.owner,   // the seller
      sender: req.user.id, // the buyer
      type: "order_placed",
      targetType: "Order",
      targetId: order._id,
      snapshot: {
        title: "",   // populated by the seller's order management UI
        price: `₦${Number(property.amount).toLocaleString("en-NG")}`,
        image: "",
        location: "",
      },
    })

    try {
      const [seller, buyer] = await Promise.all([
        User.findById(property.owner).select("fullName email username"),
        User.findById(req.user.id).select("fullName username"),
      ])
      if (seller?.email) {
        const resend = getResendClient()
        const listingLocation = [property.location?.town, property.location?.state].filter(Boolean).join(", ")
        const listingPrice = property.amount ? `₦${Number(property.amount).toLocaleString("en-NG")}` : ""
        const buyerName = buyer?.fullName || buyer?.username || "A buyer"
        const orderUrl = `${process.env.APP_URL}/orders/${order._id}`

        await resend.emails.send({
          from: process.env.AUTH_EMAIL,
          to: seller.email,
          subject: "Your listing has been ordered",
          html: renderListingOrderedEmail({
            agentName: seller.fullName,
            buyerName,
            listingTitle: property.title || "",
            listingPrice,
            listingLocation,
            orderUrl,
          }),
        })
      }
    } catch (emailError) {
      console.error("Failed to send listing ordered email:", emailError.message)
    }

    return res.status(201).json({ success: true, order })
  } catch (error) {
    return res.status(500).json({ message: "Failed to create order", error: error.message })
  }
})

// Update an order status (protected)
router.patch("/orders/:orderId/status", authMiddleware, async (req, res) => {
  try {
    const { status: nextStatusRaw, paymentStatus: nextPaymentStatusRaw, note = "" } = req.body
    const nextStatus = nextStatusRaw ? normalizeOrderStatus(nextStatusRaw) : ""
    const nextPaymentStatus = nextPaymentStatusRaw ? normalizeOrderStatus(nextPaymentStatusRaw) : ""

    if (!nextStatus && !nextPaymentStatus) {
      return res.status(400).json({ message: "status or paymentStatus is required" })
    }

    // Old seller approval flow retired:
    // the order now only moves through cancellation or completion.
    const validStatuses = new Set(["completed", "cancelled"])
    const validPaymentStatuses = new Set(["pending_proof", "paid"])

    if (nextStatus && !validStatuses.has(nextStatus)) {
      return res.status(400).json({ message: "Invalid order status" })
    }
    if (nextPaymentStatus && !validPaymentStatuses.has(nextPaymentStatus)) {
      return res.status(400).json({ message: "Invalid payment status" })
    }

    const order = await Order.findById(req.params.orderId)
      .populate("property", "title amount commission listing_type location media status owner")
      .populate("buyer", "fullName username avatar")
      .populate("seller", "fullName username avatar")

    if (!order) {
      return res.status(404).json({ message: "Order not found" })
    }

    const now = Date.now()
    const expiresAt = order.expiresAt ? new Date(order.expiresAt).getTime() : null
    const isExpired = expiresAt && now > expiresAt && !TERMINAL_ORDER_STATUSES.has(normalizeOrderStatus(order.status))

    if (isExpired) {
      order.status = "expired"
      if (["unpaid", "pending_proof"].includes(normalizeOrderStatus(order.paymentStatus))) {
        order.paymentStatus = "failed"
      }
      await order.save()
      await syncPropertyStatusFromOrder(order, "expired")
      await notify({
        recipient: order.buyer,
        sender: order.seller,
        type: "order_expired",
        targetType: "Order",
        targetId: order._id,
        snapshot: orderSnapshot(order),
      })
      if (order.seller) {
        await notify({
          recipient: order.seller,
          sender: order.buyer,
          type: "order_expired",
          targetType: "Order",
          targetId: order._id,
          snapshot: orderSnapshot(order),
        })
      }
      return res.status(409).json({ message: "Order has expired" })
    }

    const requesterId = String(req.user.id)
    const buyerId = String(order.buyer?._id || order.buyer)
    const sellerId = String(order.seller?._id || order.seller)
    const isBuyer = requesterId === buyerId
    const isSeller = requesterId === sellerId

    if (!isBuyer && !isSeller) {
      return res.status(403).json({ message: "You are not allowed to update this order" })
    }

    const propertyStatus = normalizeOrderStatus(order.property?.status)
    const propertyUnavailable = !propertyStatus || propertyStatus !== "reserved"

    // Buyer flow:
    // - can cancel their own order
    // - can mark payment as pending proof
    if (isBuyer) {
      if (nextStatus && nextStatus !== "cancelled") {
        return res.status(403).json({ message: "Buyers can only cancel an order" })
      }
      if (nextPaymentStatus && nextPaymentStatus !== "pending_proof") {
        return res.status(403).json({ message: "Buyers can only mark payment as pending proof" })
      }
    }

    // Seller flow:
    // - can cancel only when the property is no longer available
    // - can confirm payment only after the buyer has marked it as pending proof
    if (isSeller) {
      if (nextStatus === "cancelled" && !propertyUnavailable) {
        return res.status(409).json({ message: "Property is still reserved, so this order cannot be cancelled from the seller side" })
      }

      if (nextStatus && nextStatus !== "cancelled" && nextStatus !== "completed") {
        return res.status(403).json({ message: "Seller approval/rejection is no longer part of the order flow" })
      }

      if (nextPaymentStatus && nextPaymentStatus !== "paid") {
        return res.status(403).json({ message: "Seller can only confirm payment as paid" })
      }

      if (nextStatus === "completed" && normalizeOrderStatus(order.paymentStatus) !== "pending_proof" && nextPaymentStatus !== "paid") {
        return res.status(409).json({ message: "Payment must be marked as pending proof before the seller can confirm it" })
      }
    }

    if (note.toString().trim()) {
      order.note = note.toString().trim()
    }

    const shouldRestorePropertyOnCancel = nextStatus === "cancelled" && isBuyer

    if (nextStatus) {
      order.status = nextStatus

      if (nextStatus === "completed") {
        // Old approval path retired: completion now only follows seller
        // payment confirmation, not a separate approval step.
        await syncPropertyStatusFromOrder(order, nextStatus)
      }

      if (nextStatus === "cancelled") {
        await notify({
          recipient: order.buyer,
          sender: order.seller,
          type: "order_cancelled",
          targetType: "Order",
          targetId: order._id,
          snapshot: orderSnapshot(order),
        })
        if (order.seller) {
          await notify({
            recipient: order.seller,
            sender: order.buyer,
            type: "order_cancelled",
            targetType: "Order",
            targetId: order._id,
            snapshot: orderSnapshot(order),
          })
        }

        if (shouldRestorePropertyOnCancel) {
          // Buyer cancellations release the reservation back to available.
          await syncPropertyStatusFromOrder(order, "cancelled")
        }
      }

      if (nextStatus === "completed" && normalize(order.paymentStatus) !== "paid") {
        order.paymentStatus = "paid"
      }
    }

    if (nextPaymentStatus) {
      if (nextPaymentStatus === "pending_proof" && !isBuyer) {
        return res.status(403).json({ message: "Only the buyer can mark payment as pending proof" })
      }
      if (nextPaymentStatus === "paid" && !isSeller) {
        return res.status(403).json({ message: "Only the seller can confirm payment" })
      }
      order.paymentStatus = nextPaymentStatus

      if (nextPaymentStatus === "paid") {
        order.status = "completed"
        await syncPropertyStatusFromOrder(order, "completed")
      }
    }

    await order.save()

    return res.status(200).json({
      success: true,
      order,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to update order", error: error.message })
  }
})

/*===================================================
  Likes + bookmarks for Requests and Properties
  ===================================================*/

// Toggle like on a request (expects { liked: true/false })
router.post("/requests/:id/like", authMiddleware, async (req, res) => {
  try {
    const { liked } = req.body
    const request = await Request.findById(req.params.id)

    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }

    const userId = req.user.id
    const alreadyLiked = request.likes.some((id) => id.equals(userId))

    if (liked && !alreadyLiked) {
      request.likes.push(userId)
      request.likeCount = Number(request.likeCount || 0) + 1
    }

    if (!liked && alreadyLiked) {
      request.likes = request.likes.filter((id) => !id.equals(userId))
      request.likeCount = Math.max(0, Number(request.likeCount || 0) - 1)
    }

    await request.save()
    if (liked && !alreadyLiked) {
      await notify({
        recipient:  request.requester,
        sender:     req.user.id,
        type:       "like_request",
        targetType: "Request",
        targetId:   request._id,
        snapshot:   requestSnapshot(request),
      })
    }
    return res.status(200).json({
      success: true,
      likedByMe: !!liked,
      likeCount: request.likeCount,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update request like",
      error: error.message,
    })
  }
})

// Toggle like on a property comment (expects { liked: true/false })
router.post("/comments/:id/like", authMiddleware, async (req, res) => {
  try {
    const { liked } = req.body
    const comment = await Comment.findById(req.params.id)

    if (!comment) {
      return res.status(404).json({ message: "Comment not found" })
    }

    const userId = req.user.id
    const alreadyLiked = comment.likes.some((id) => id.equals(userId))

    if (liked && !alreadyLiked) {
      comment.likes.push(userId)
      comment.likeCount = Number(comment.likeCount || 0) + 1
    }

    if (!liked && alreadyLiked) {
      comment.likes = comment.likes.filter((id) => !id.equals(userId))
      comment.likeCount = Math.max(0, Number(comment.likeCount || 0) - 1)
    }

    await comment.save()

    return res.status(200).json({
      success: true,
      likedByMe: !!liked,
      likeCount: comment.likeCount,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update comment like",
      error: error.message,
    })
  }
})

// Toggle like on a request discussion comment (expects { liked: true/false })
router.post("/discussions/:id/like", authMiddleware, async (req, res) => {
  try {
    const { liked } = req.body
    const discussion = await Discussion.findById(req.params.id)

    if (!discussion) {
      return res.status(404).json({ message: "Discussion comment not found" })
    }

    const userId = req.user.id
    const alreadyLiked = discussion.likes.some((id) => id.equals(userId))

    if (liked && !alreadyLiked) {
      discussion.likes.push(userId)
      discussion.likeCount = Number(discussion.likeCount || 0) + 1
    }

    if (!liked && alreadyLiked) {
      discussion.likes = discussion.likes.filter((id) => !id.equals(userId))
      discussion.likeCount = Math.max(0, Number(discussion.likeCount || 0) - 1)
    }

    await discussion.save()

    return res.status(200).json({
      success: true,
      likedByMe: !!liked,
      likeCount: discussion.likeCount,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update discussion like",
      error: error.message,
    })
  }
})

// Toggle bookmark on a request (expects { bookmarked: true/false })
router.post("/requests/:id/bookmark", authMiddleware, async (req, res) => {
  try {
    const { bookmarked } = req.body

    const request = await Request.findById(req.params.id).select("_id")
    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }

    if (bookmarked) {
      // Create bookmark if it does not exist.
      await Bookmark.updateOne(
        { user: req.user.id, targetType: "Request", targetId: request._id },
        { $setOnInsert: { user: req.user.id, targetType: "Request", targetId: request._id } },
        { upsert: true }
      )
    } else {
      // Remove bookmark if it exists.
      await Bookmark.deleteOne({
        user: req.user.id,
        targetType: "Request",
        targetId: request._id,
      })
    }

    return res.status(200).json({ success: true, bookmarked: !!bookmarked })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update request bookmark",
      error: error.message,
    })
  }
})

// Toggle like on a property (expects { liked: true/false })
router.post("/properties/:id/like", authMiddleware, async (req, res) => {
  try {
    const { liked } = req.body
    const property = await Property.findById(req.params.id)

    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }

    const userId = req.user.id
    const alreadyLiked = property.likes.some((id) => id.equals(userId))

    if (liked && !alreadyLiked) {
      property.likes.push(userId)
      property.likeCount = Number(property.likeCount || 0) + 1
    }

    if (!liked && alreadyLiked) {
      property.likes = property.likes.filter((id) => !id.equals(userId))
      property.likeCount = Math.max(0, Number(property.likeCount || 0) - 1)
    }

    await property.save()

    if (liked && !alreadyLiked) {// Send notification to property owner about new like.
      await notify({
        recipient:  property.owner,
        sender:     req.user.id,
        type:       "like_property",
        targetType: "Property",
        targetId:   property._id,
        snapshot:   propertySnapshot(property),
      })
    }
    return res.status(200).json({
      success: true,
      likedByMe: !!liked,
      likeCount: property.likeCount,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update property like",
      error: error.message,
    })
  }
})


/*===================================================
  Bookmarks (polymorphic)
  ===================================================*/

// Fetch bookmarks for the current user. Optionally filter by ?type=Property|Request|Comment
router.get("/bookmarks", authMiddleware, async (req, res) => {
  try {
    const { type } = req.query
    const filter = { user: req.user.id }
    if (type) filter.targetType = type

    const rawBookmarks = await Bookmark.find(filter).sort({ createdAt: -1 })

    const propertyIds = []
    const requestIds = []

    rawBookmarks.forEach((bookmark) => {
      const type = (bookmark.targetType || "").toLowerCase()
      if (type === "property" || type === "listing") {
        propertyIds.push(bookmark.targetId)
      }
      if (type === "request") {
        requestIds.push(bookmark.targetId)
      }
    })

    const [properties, requests] = await Promise.all([
      propertyIds.length > 0
        ? Property.find({ _id: { $in: propertyIds } })
            .populate("owner", "fullName username avatar kycStatus plan role")
            .lean()
        : Promise.resolve([]),
      requestIds.length > 0
        ? Request.find({ _id: { $in: requestIds } })
            .populate("requester", "fullName username avatar kycStatus plan role")
            .lean()
        : Promise.resolve([]),
    ])

    const propertyMap = new Map(properties.map((item) => [item._id.toString(), item]))
    const requestMap = new Map(requests.map((item) => [item._id.toString(), item]))

    const bookmarks = rawBookmarks.map((bookmark) => {
      const type = (bookmark.targetType || "").toLowerCase()
      const targetId = bookmark.targetId?.toString()
      const target =
        type === "request"
          ? requestMap.get(targetId)
          : propertyMap.get(targetId)

      return {
        ...bookmark.toObject(),
        target,
      }
    })

    return res.status(200).json({ success: true, bookmarks })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch bookmarks",
      error: error.message,
    })
  }
})

/*=========================================================
  Search endpoint for properties and requests (basic text search on title/description)
  ===========================================================*/
  router.get("/search", async (req, res) => {
  try {
    const {
      q            = "",
      type         = "listing",
      minPrice,
      maxPrice,
      location:    locationFilter,
      propertyType,
      listingType,
      sort         = "relevance",
      page         = 1,
      limit        = 20,
    } = req.query
 
    // Clamp pagination to safe bounds
    const safeLimit = Math.min(Number(limit) || 20, 50)
    const safePage  = Math.max(Number(page)  || 1,  1)
    const skip      = (safePage - 1) * safeLimit
 
    // Normalise the search term once 
    const term = q.trim()
 
    // Sort map for property queries 
    const sortMap = {
      "price-low":  { amount: 1 },
      "price-high": { amount: -1 },
      "newest":     { createdAt: -1 },
      "relevance":  { createdAt: -1 }, // fallback; swap for text-score when Atlas Search is added
    }
    const sortObj = sortMap[sort] || sortMap["relevance"]
 
    // Shared location sub-query (reused in both property and request) 
    const locationConditions = (field = "location") =>
      locationFilter
        ? [
            { [`${field}.town`]:  { $regex: locationFilter, $options: "i" } },
            { [`${field}.state`]: { $regex: locationFilter, $options: "i" } },
          ]
        : null
 
    //  PROPERTY QUERY
    let listings = []
 
    if (type === "listing" || type === "all") {
      // Only surface approved, available properties
      const propertyQuery = {
        status: "available",
        $or: [
          { moderationStatus: "approved" },
          { moderationStatus: { $exists: false } },
        ],
      }
 
      // Free-text: title, description, location, property_type
      if (term) {
        propertyQuery.$and = [
          {
            $or: [
              { title:             { $regex: term, $options: "i" } },
              { description:       { $regex: term, $options: "i" } },
              { "location.town":   { $regex: term, $options: "i" } },
              { "location.state":  { $regex: term, $options: "i" } },
              { property_type:     { $regex: term, $options: "i" } },
            ],
          },
        ]
      }
 
      // Filter: property type
      if (propertyType) propertyQuery.property_type = propertyType
 
      // Filter: listing type
      if (listingType) propertyQuery.listing_type = listingType
 
      // Filter: location (town or state)
      const locConds = locationConditions()
      if (locConds) {
        propertyQuery.$and = [...(propertyQuery.$and || []), { $or: locConds }]
      }
 
      // Filter: price range
      if (minPrice || maxPrice) {
        propertyQuery.amount = {}
        if (minPrice) propertyQuery.amount.$gte = Number(minPrice)
        if (maxPrice) propertyQuery.amount.$lte = Number(maxPrice)
      }
 
      // When type === "all", split the limit between listings (70%) and requests (30%)
      const listingLimit = type === "all" ? Math.ceil(safeLimit * 0.7) : safeLimit
 
      listings = await Property.find(propertyQuery)
        .sort(sortObj)
        .skip(type === "all" ? 0 : skip) // pagination only applies to single-type queries
        .limit(listingLimit)
        .populate("owner", "fullName username avatar kycStatus")
        .lean() 
 
      // Tag each result so the frontend knows which card type to render
      listings = listings.map((p) => ({ ...p, _type: "listing" }))
    }
    //  REQUEST QUERY
    let requests = []
 
    if (type === "request" || type === "all") {
      const requestQuery = {
        status: { $ne: "expired" },
      }
 
      if (term) {
        requestQuery.$or = [
          { description:       { $regex: term, $options: "i" } },
          { category:          { $regex: term, $options: "i" } },
          { "location.town":   { $regex: term, $options: "i" } },
          { "location.state":  { $regex: term, $options: "i" } },
        ]
      }
 
      const locConds = locationConditions()
      if (locConds) {
        // Merge with existing $or if term search already set one
        if (requestQuery.$or) {
          requestQuery.$and = [{ $or: requestQuery.$or }, { $or: locConds }]
          delete requestQuery.$or
        } else {
          requestQuery.$or = locConds
        }
      }
 
      const requestLimit = type === "all" ? Math.floor(safeLimit * 0.3) : safeLimit
 
      requests = await Request.find(requestQuery)
        .sort({ createdAt: -1 })
        .skip(type === "all" ? 0 : skip)
        .limit(requestLimit)
        // role and plan are needed for isAgent and isPremium badges
        .populate("requester", "fullName username avatar kycStatus role plan")
        .lean()
 
      requests = requests.map((r) => ({ ...r, _type: "request" }))
    }

    let items = []
    //  MERGE + RESPOND 
    if (type === "all") {
      // Interleave: sort combined results newest-first
      items = [...listings, ...requests].sort(
        (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
      )
    } else if (type === "listing") {
      items = listings
    } else {
      items = requests
    }
 
    return res.status(200).json({
      success: true,
      page:    safePage,
      limit:   safeLimit,
      total:   items.length, // NOTE: replace with countDocuments() for accurate pagination
      items,
    })
  } catch (error) {
    console.error("Search error:", error)
    return res.status(500).json({ message: "Search failed", error: error.message })
  }
})

/*============================================
  Chats / Inbox Conversations
 ============================================*/
 router.get("/conversations", authMiddleware, async (req, res) => {
  try {
    const me = await User.findById(req.user.id).select("blockedUsers")
    const conversations = await Conversation.find({
      participants: req.user.id,
    })
      .sort({ lastMessageAt: -1 }) // most recently active first
      .populate("participants", "fullName username avatar kycStatus plan blockedUsers")

    // Hide conversations that are blocked in either direction.
    const visibleConversations = conversations.filter((conversation) => {
      const otherUserId = getConversationPartnerId(conversation, req.user.id)
      if (!otherUserId) return false

      const other = conversation.participants.find((p) => String(p._id) === String(otherUserId))
      if (!other) return false

      const blockedByMe = hasBlockedUser(me, otherUserId)
      const blockedByThem = hasBlockedUser(other, req.user.id)
      return !blockedByMe && !blockedByThem
    })

    return res.status(200).json({ success: true, conversations: visibleConversations })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch conversations", error: error.message })
  }
})
/**
 * POST /conversations
 * Find-or-create a 1-to-1 conversation between the caller and { recipientId }.
 * Called by the frontend when the user taps "Contact Agent" on a listing —
 * if a conversation already exists it is returned instead of duplicated.
 */
router.post("/conversations", authMiddleware, async (req, res) => {
  try {
    const { recipientId } = req.body

    if (!recipientId) {
      return res.status(400).json({ message: "recipientId is required" })
    }
    if (recipientId === req.user.id) {
      return res.status(400).json({ message: "You cannot message yourself" })
    }

    const [me, recipient] = await Promise.all([
      User.findById(req.user.id).select("blockedUsers"),
      User.findById(recipientId).select("_id blockedUsers"),
    ])

    if (!recipient) {
      return res.status(404).json({ message: "Recipient not found" })
    }

    // Respect block lists in both directions before creating a thread.
    if (hasBlockedUser(me, recipientId) || hasBlockedUser(recipient, req.user.id)) {
      return res.status(403).json({ message: "You cannot start a conversation with this user" })
    }

    // Sort participant IDs so the unique index is order-independent.
    const participants = [req.user.id.toString(), recipientId.toString()].sort()

    // upsert=true → create if absent, return existing if present.
    const conversation = await Conversation.findOneAndUpdate(
      { participants },
      { $setOnInsert: { participants, lastMessageAt: null } },
      { upsert: true, new: true }
    ).populate("participants", "fullName username avatar kycStatus plan")

    return res.status(200).json({ success: true, conversation })
  } catch (error) {
    return res.status(500).json({ message: "Failed to create conversation", error: error.message })
  }
})

/* ==========================================================
 * GET /CONVERSATIONS/:ID/MESSAGES
 * Returns paginated messages for a conversation oldest-first (good for a chat window).
 * Only participants may read the messages.
 * ==========================================================*/
router.get("/conversations/:id/messages", authMiddleware, async (req, res) => {
  try {
    const conversation = await Conversation.findById(req.params.id).select("participants")
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found" })
    }

    // Guard: only the two participants may access this thread.
    const isMember = conversation.participants.some((p) => p.equals(req.user.id))
    if (!isMember) {
      return res.status(403).json({ message: "Access denied" })
    }

    const partnerId = getConversationPartnerId(conversation, req.user.id)
    const [me, partner] = await Promise.all([
      User.findById(req.user.id).select("blockedUsers"),
      partnerId ? User.findById(partnerId).select("blockedUsers") : null,
    ])

    if (hasBlockedUser(me, partnerId) || hasBlockedUser(partner, req.user.id)) {
      return res.status(403).json({ message: "This conversation is blocked" })
    }

    const { page = 1, limit = 50 } = req.query
    const safeLimit = Math.min(Number(limit) || 50, 100)
    const safePage  = Math.max(Number(page)  || 1,  1)
    const skip      = (safePage - 1) * safeLimit

    const messages = await Message.find({ conversation: req.params.id })
      .sort({ createdAt: 1 }) // oldest → newest (natural chat order)
      .skip(skip)
      .limit(safeLimit)
      .populate("sender", "fullName username avatar")

    // Mark unread messages from the other person as read now that the user opened the chat.
    await Message.updateMany(
      {
        conversation: req.params.id,
        sender: { $ne: req.user.id }, // messages NOT sent by me
        read: false,
      },
      { $set: { read: true } }
    )

    return res.status(200).json({ success: true, messages })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch messages", error: error.message })
  }
})

/**
 * POST /conversations/:id/messages
 * Send a new message inside a conversation.
 * Updates the conversation's lastMessage snapshot atomically.
 */
router.post("/conversations/:id/messages", authMiddleware, async (req, res) => {
  try {
    const text = req.body?.text?.toString().trim()
    if (!text) {
      return res.status(400).json({ message: "Message text is required" })
    }

    const conversation = await Conversation.findById(req.params.id).select("participants")
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found" })
    }

    const isMember = conversation.participants.some((p) => p.equals(req.user.id))
    if (!isMember) {
      return res.status(403).json({ message: "Access denied" })
    }

    const partnerId = getConversationPartnerId(conversation, req.user.id)
    const [me, partner] = await Promise.all([
      User.findById(req.user.id).select("blockedUsers"),
      partnerId ? User.findById(partnerId).select("blockedUsers") : null,
    ])

    if (hasBlockedUser(me, partnerId) || hasBlockedUser(partner, req.user.id)) {
      return res.status(403).json({ message: "This conversation is blocked" })
    }

    // Persist the message.
    const message = await Message.create({
      conversation: conversation._id,
      sender: req.user.id,
      text,
    })

    // Keep the conversation's lastMessage snapshot fresh for the inbox list.
    await Conversation.updateOne(
      { _id: conversation._id },
      {
        $set: {
          lastMessage: {
            text,
            sender: req.user.id,
            sentAt: message.createdAt,
          },
          lastMessageAt: message.createdAt,
        },
      }
    )

    const populated = await message.populate("sender", "fullName username avatar")

    return res.status(201).json({ success: true, message: populated })
  } catch (error) {
    return res.status(500).json({ message: "Failed to send message", error: error.message })
  }
})

/* =========================================================
 * POST /USERS/:ID/BLOCK
 * Blocks another user for the current account.
 * =========================================================*/
router.post("/users/:id/block", authMiddleware, async (req, res) => {
  try {
    const targetId = req.params.id

    if (!targetId) {
      return res.status(400).json({ message: "Target user id is required" })
    }

    if (String(targetId) === String(req.user.id)) {
      return res.status(400).json({ message: "You cannot block yourself" })
    }

    const targetUser = await User.findById(targetId).select("_id")
    if (!targetUser) {
      return res.status(404).json({ message: "User not found" })
    }

    const currentUser = await User.findById(req.user.id).select("blockedUsers")
    if (!currentUser) {
      return res.status(404).json({ message: "Current user not found" })
    }

    // Use $addToSet so the operation is safe to repeat without duplicates.
    const alreadyBlocked = hasBlockedUser(currentUser, targetId)
    if (!alreadyBlocked) {
      await User.updateOne(
        { _id: req.user.id },
        { $addToSet: { blockedUsers: targetUser._id } }
      )
    }

    return res.status(200).json({
      success: true,
      message: alreadyBlocked ? "User already blocked" : "User blocked",
      blocked: true,
      targetId,
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to block user", error: error.message })
  }
})

/* =========================================================
 * POST /REPORTS
 * Generic report endpoint for chat/message reports.
 * The frontend sends targetType="message" with a conversation id.
 * =========================================================*/
router.post("/reports", authMiddleware, async (req, res) => {
  try {
    const { targetType, targetId, reason, details = "" } = req.body

    const validTargetTypes = ["message"]
    const validReasons = [
      "spam",
      "fraud",
      "harassment",
      "inappropriate_content",
      "off_platform_contact",
      "abusive_language",
      "other",
    ]

    if (!targetType || !validTargetTypes.includes(targetType)) {
      return res.status(400).json({ message: "A valid report targetType is required" })
    }

    if (!targetId) {
      return res.status(400).json({ message: "A targetId is required" })
    }

    if (!reason || !validReasons.includes(reason)) {
      return res.status(400).json({ message: "A valid report reason is required" })
    }

    if (details && details.length > 300) {
      return res.status(400).json({ message: "Report details exceed the maximum length of 300 characters" })
    }

    if (targetType === "message") {
      const conversation = await Conversation.findById(targetId).select("participants")
      if (!conversation) {
        return res.status(404).json({ message: "Conversation not found" })
      }

      const isMember = conversation.participants.some((p) => p.equals(req.user.id))
      if (!isMember) {
        return res.status(403).json({ message: "You cannot report a conversation you are not part of" })
      }
    }

    await Report.create({
      reporter: req.user.id,
      targetType,
      targetId,
      reason,
      details: details.toString().trim().slice(0, 300),
    })

    return res.status(200).json({ success: true, message: "Report submitted" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to submit report", error: error.message })
  }
})


/* =========================================================
  NOTIFICATIONS
 * GET /NOTIFICATIONS
 * Returns paginated notifications for the logged-in user, newest first.
 * =========================================================*/
router.get("/notifications", authMiddleware, async (req, res) => {
  try {
    const { page = 1, limit = 30 } = req.query
    const safeLimit = Math.min(Number(limit) || 30, 50)
    const safePage  = Math.max(Number(page)  || 1,  1)
    const skip      = (safePage - 1) * safeLimit

    const [items, unreadCount] = await Promise.all([
      Notification.find({ recipient: req.user.id })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .populate("sender", "fullName username avatar kycStatus"),

      // Unread badge count — returned separately so the UI can show it
      // in the header bell icon without re-counting from the items array.
      Notification.countDocuments({ recipient: req.user.id, read: false }),
    ])

    return res.status(200).json({ success: true, items, unreadCount })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch notifications", error: error.message })
  }
})

/* ===================================================
 * PATCH /NOTIFICATIONS/READ-ALL
 * Marks all of the current user's notifications as read.
   ===================================================*/
router.patch("/notifications/read-all", authMiddleware, async (req, res) => {
  try {
    await Notification.updateMany(
      { recipient: req.user.id, read: false },
      { $set: { read: true } }
    )

    return res.status(200).json({ success: true, message: "All notifications marked as read" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to mark all as read", error: error.message })
  }
})

/* =======================================
 * PATCH /NOTIFICATIONS/:ID/READ
 * Marks a single notification as read.
   =======================================*/
router.patch("/notifications/:id/read", authMiddleware, async (req, res) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.user.id }, // recipient guard prevents other users marking yours
      { $set: { read: true } },
      { new: true }
    )

    if (!notification) {
      return res.status(404).json({ message: "Notification not found" })
    }

    return res.status(200).json({ success: true, notification })
  } catch (error) {
    return res.status(500).json({ message: "Failed to mark notification as read", error: error.message })
  }
})

/* ========================================================
 * DELETE /NOTIFICATIONS/:ID
 * Deletes a single notification. Only the recipient may delete it.
   ========================================================*/
router.delete("/notifications/:id", authMiddleware, async (req, res) => {
  try {
    const notification = await Notification.findOneAndDelete({
      _id: req.params.id,
      recipient: req.user.id,
    })

    if (!notification) {
      return res.status(404).json({ message: "Notification not found" })
    }

    return res.status(200).json({ success: true, message: "Notification deleted" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to delete notification", error: error.message })
  }
})

// DELETE /properties/:id (owner only)
router.delete("/properties/:id", authMiddleware, async (req, res) => {
  try {
    const property = await Property.findById(req.params.id).select("owner media")
    if (!property) {
      return res.status(404).json({ message: "Property not found" })
    }
    if (property.owner.toString() !== req.user.id) {
      return res.status(403).json({ message: "You can only delete your own listings" })
    }

    // Delete all media from Cloudinary before removing the DB record
    if (property.media?.length > 0) {
      await Promise.allSettled(
        property.media.map((m) =>
          cloudinary.uploader.destroy(m.publicId, {
            resource_type: m.resourceType || "image",
          })
        )
      )
    }

    await Property.findByIdAndDelete(req.params.id)

    // Clean up related data
    await Promise.allSettled([
      Comment.deleteMany({ property: req.params.id }),
      Bookmark.deleteMany({ targetType: "Property", targetId: req.params.id }),
    ])

    return res.status(200).json({ success: true, message: "Listing deleted successfully" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to delete listing", error: error.message })
  }
})

// DELETE /requests/:id (owner only)
router.delete("/requests/:id", authMiddleware, async (req, res) => {
  try {
    const request = await Request.findById(req.params.id).select("requester")
    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }
    if (request.requester.toString() !== req.user.id) {
      return res.status(403).json({ message: "You can only delete your own requests" })
    }

    await Request.findByIdAndDelete(req.params.id)

    // Clean up related data
    await Promise.allSettled([
      Discussion.deleteMany({ request: req.params.id }),
      RequestResponse.deleteMany({ request: req.params.id }),
      Bookmark.deleteMany({ targetType: "Request", targetId: req.params.id }),
    ])

    return res.status(200).json({ success: true, message: "Request deleted successfully" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to delete request", error: error.message })
  }
})

// POST /requests/:id/report
router.post("/requests/:id/report", authMiddleware, async (req, res) => {
  try {
    const { reason, details = "" } = req.body

    const validReasons = ["spam", "fraud", "harassment", "fake_listing", "inappropriate_content", "other"]
    if (!reason || !validReasons.includes(reason)) {
      return res.status(400).json({ message: "A valid report reason is required" })
    }

    if (details && details.length > 300) {
      return res.status(400).json({ message: "Report details exceed the maximum length of 300 characters" })
    }
    
    const request = await Request.findById(req.params.id).select("requester reportsCount moderationStatus moderationReasons")
    if (!request) {
      return res.status(404).json({ message: "Request not found" })
    }

    if (request.requester.toString() === req.user.id) {
      return res.status(400).json({ message: "You cannot report your own request" })
    }

    const alreadyReported = await Report.exists({
      reporter: req.user.id,
      targetType: "request",
      targetId: request._id,
    })
    if (alreadyReported) {
      return res.status(409).json({ message: "You have already reported this request" })
    }

    await Report.create({
      reporter: req.user.id,
      targetType: "request", 
      targetId: request._id,
      reason,
      details: details.toString().trim().slice(0, 300),
    })

    // Same threshold/shape as Property's auto-flag.
    request.reportsCount = Number(request.reportsCount || 0) + 1

    if (request.reportsCount >= 5 && request.moderationStatus === "approved") {
      request.moderationStatus = "flagged"
      request.moderationReasons = [
        ...(request.moderationReasons || []),
        "Auto-flagged due to user reports",
      ]
    }

    await request.save()

    return res.status(200).json({ success: true, message: "Report submitted" })
  } catch (error) {
    return res.status(500).json({ message: "Failed to submit report", error: error.message })
  }
})
// ===============================================
// ========== Admin Section Endpoints ============
// ===============================================

// Admin Login
router.post("/admin/login", async (req, res) => {
  try {
    const { email, password } = req.body

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" })
    }
    const errors = {}
    if (email.length > 50) {
      errors.email = "Email length cannot surpass 50 characters"
    } else if (!/^\S+@\S+\.\S+$/.test(email)) {
      errors.email = "Invalid email address"
    }

    if (password.length < 6) {
      errors.password = "Password must be at least 6 characters"
    } 

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ errors })
    }

    const admin = await Admin.findOne({ email: email.toLowerCase().trim() })
    if (!admin) {
      return res.status(401).json({ message: "Invalid credentials" })
    }

    if (admin.status !== "active") {
      return res.status(403).json({ message: "Admin account is disabled" })
    }

    const isPasswordValid = await admin.comparePassword(password)
    if (!isPasswordValid) {
      return res.status(401).json({ message: "Incorrect email or password" })
    }

    admin.lastLoginAt = new Date()
    await admin.save()

    const token = jwt.sign(
      {
        id: admin._id,
        type: "admin",
        role: admin.role,
      },
      process.env.JWT_SECRET,
      { expiresIn: "168h" }
    )

    return res.status(200).json({
      success: true,
      token,
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        permissions: admin.permissions,
        avatar: admin.avatar,
        lastLoginAt: admin.lastLoginAt,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to login admin",
      error: error.message,
    })
  }
})

router.get("/admin/me", adminAuthMiddleware, async (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      admin: req.admin,
    }) 
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch admin profile",
      error: error.message,
    })
  }
})

router.get("/admin/dashboard/overview", adminAuthMiddleware, async (req, res) => {
  try {
    const [
      totalUsers,
      verifiedAgents,
      pendingKycCount,
      completedOrdersCount,
      listingsCount,
      paymentsCount,
      openReportsCount,
      flaggedPropertiesCount,
      recentKycSubmissions,
      recentOrders,
      recentPayments,
      recentReports,
      flaggedProperties,
    ] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ role: "agent", kycStatus: "verified", status: "active" }),
      KycSubmission.countDocuments({ status: { $in: ["submitted", "in_review"] } }),
      Order.countDocuments({ status: "completed" }),
      Property.countDocuments({}),
      SubscriptionPayment.countDocuments({}),
      Report.countDocuments({ status: { $in: ["open", "in_review"] } }),
      Property.countDocuments({ moderationStatus: { $in: ["pending", "flagged", "rejected"] } }),
      KycSubmission.find()
        .sort({ submittedAt: -1, createdAt: -1 })
        .limit(5)
        .populate("user", "fullName username country emailVerified kycStatus createdAt"),
      Order.find()
        .sort({ createdAt: -1 })
        .limit(5)
        .populate("property", "title amount location")
        .populate("buyer", "fullName username")
        .populate("seller", "fullName username"),
      SubscriptionPayment.find()
      .sort({ createdAt: -1 })
      .limit(5)
      .populate("user", "fullName username"),
      Report.find({ status: { $in: ["open", "in_review"] } })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate("reporter", "fullName username"),
      Property.find({ moderationStatus: { $in: ["pending", "flagged", "rejected"] } })
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(5)
        .populate("owner", "fullName username"),
    ])

    const mapKycStatus = (value = "") => {
      const normalized = normalize(value)
      if (normalized === "verified" || normalized === "approved") return "approved"
      if (normalized === "rejected") return "rejected"
      return "pending"
    }

    const kycApplications = recentKycSubmissions.map((submission) => {
      const applicant = submission.user || {}
      const status = mapKycStatus(submission.status)
      const addressLabel = submission.officeAddress || applicant.country || "Nigeria"

      return {
        id: submission._id.toString(),
        applicantName: applicant.fullName || submission.businessName || "Unknown applicant",
        location: addressLabel,
        status,
        livenessCheck: submission.diditSessionId ? (status === "approved" ? "passed" : "pending") : "pending",
        idVerification:
          status === "approved" ? "passed" : status === "rejected" ? "failed" : "pending",
        proofOfAddress:
          (submission.addressProof?.url || status === "approved")
            ? "passed"
            : status === "rejected"
            ? "failed"
            : "pending",
        submittedAt: formatRelativeTime(submission.submittedAt || submission.createdAt),
      }
    })

    const orders = recentOrders.map((order) => {
      const buyer = order.buyer || {}
      const seller = order.seller || {}

      return {
        id: order._id.toString(),
        property: order.property?.title || "Property",
        customer: buyer.fullName || buyer.username || "Buyer",
        agent: seller.fullName || seller.username || "Seller",
        amount: formatCurrency(order.amount),
        status: toTitleCase(order.status),
        createdAt: formatRelativeTime(order.createdAt),
        reservationEnds: order.expiresAt
          ? new Date(order.expiresAt).toLocaleDateString("en-NG", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })
          : "-",
      }
    })

    const payments = recentPayments.map((payment) => ({
      id: payment._id.toString(),
      orderId: `Subscription (${toTitleCase(payment.plan)})`, // no Order — replaces the old orderId slot
      customer: payment.user?.fullName || payment.user?.username || "Customer",
      agent: "VenloRent", // platform revenue, not a seller payout — replaces the old "agent"/payee slot
      amount: formatCurrency(payment.amount),
      gateway: "Bachs",
      status: toTitleCase(payment.status || "successful"),
      date: formatRelativeTime(payment.createdAt),
    }))

    const flaggedItems = [
      ...recentReports.map((report) => ({
        id: `report-${report._id.toString()}`,
        type: toTitleCase(report.targetType),
        target: report.targetId?.toString?.().slice(-8) || "Reported item",
        reason: toTitleCase(report.reason),
        reports: 1,
        status: toTitleCase(report.status),
        createdAt: report.createdAt,
      })),
      ...flaggedProperties.map((property) => ({
        id: `property-${property._id.toString()}`,
        type: "Property",
        target: property.title || "Flagged property",
        reason: property.moderationReasons?.[0] || "Marked for review",
        reports: property.reportsCount || 0,
        status: toTitleCase(property.moderationStatus),
        createdAt: property.updatedAt || property.createdAt,
      })),
    ]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 6)
      .map(({ createdAt, ...item }) => item)

    const recentActivities = [
      ...recentKycSubmissions.map((submission) => ({
        sortAt: new Date(submission.submittedAt || submission.createdAt).getTime(),
        action:
          mapKycStatus(submission.status) === "approved"
            ? "KYC approved"
            : mapKycStatus(submission.status) === "rejected"
            ? "KYC rejected"
            : "New KYC submitted",
        user: submission.user?.fullName || submission.businessName || "KYC applicant",
      })),
      ...recentOrders.map((order) => ({
        sortAt: new Date(order.createdAt).getTime(),
        action: `Order ${toTitleCase(order.status).toLowerCase()}`,
        user:
          order.buyer?.fullName ||
          order.buyer?.username ||
          order.seller?.fullName ||
          order.seller?.username ||
          "Order participant",
      })),
      ...recentPayments.map((payment) => ({
        sortAt: new Date(payment.createdAt).getTime(),
        action: `Payment ${toTitleCase(payment.status).toLowerCase()}`,
        user: payment.user?.fullName || payment.user?.username || "Payment participant",
      })),
      ...recentReports.map((report) => ({
        sortAt: new Date(report.createdAt).getTime(),
        action: `Report ${toTitleCase(report.status).toLowerCase()}`,
        user: report.reporter?.fullName || report.reporter?.username || "Reporter",
      })),
    ]
      .sort((a, b) => b.sortAt - a.sortAt)
      .slice(0, 6)
      .map((item) => ({
        id: `${item.action}-${item.sortAt}`,
        action: item.action,
        user: item.user,
        time: formatRelativeTime(item.sortAt),
      }))

    return res.status(200).json({
      success: true,
      overview: {
        stats: {
          totalUsers,
          verifiedAgents,
          pendingKycCount,
          completedOrdersCount,
          listingsCount,
          paymentsCount,
          moderationQueueCount: openReportsCount + flaggedPropertiesCount,
        },
        kycApplications,
        orders,
        payments,
        flaggedItems,
        recentActivities,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch admin dashboard overview",
      error: error.message,
    })
  }
})

router.get("/admin/orders", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100)
    const status = normalize(req.query.status || "")
    const search = normalize(req.query.search || "")
    const allowedStatuses = new Set(["pending", "accepted", "rejected", "completed", "cancelled", "expired"])

    const query = {}
    if (status && status !== "all") {
      if (!allowedStatuses.has(status)) {
        return res.status(400).json({
          message: "Invalid order status filter",
          allowedStatuses: Array.from(allowedStatuses),
        })
      }

      query.status = status
    }

    const orders = await Order.find(query)
      .sort({ createdAt: -1 })
      .populate("property", "title amount location media")
      .populate("buyer", "fullName username avatar")
      .populate("seller", "fullName username avatar payoutDetails")

    const filteredOrders = search
      ? orders.filter((order) => {
          const propertyTitle = normalize(order.property?.title || "")
          const buyerName = normalize(order.buyer?.fullName || order.buyer?.username || "")
          const sellerName = normalize(order.seller?.fullName || order.seller?.username || "")
          const orderId = normalize(order._id.toString())
          const orderStatus = normalize(order.status || "")
          return [propertyTitle, buyerName, sellerName, orderId, orderStatus].some((field) =>
            field.includes(search)
          )
        })
      : orders

    const totalOrders = filteredOrders.length
    const totalPages = Math.max(Math.ceil(totalOrders / limit), 1)
    const currentPage = Math.min(page, totalPages)
    const start = (currentPage - 1) * limit
    const pageOrders = filteredOrders.slice(start, start + limit)

    const mappedOrders = pageOrders.map((order) => {
      const buyer = order.buyer || {}
      const seller = order.seller || {}

      return {
        id: order._id.toString(),
        property: order.property?.title || "Property",
        customer: buyer.fullName || buyer.username || "Buyer",
        agent: seller.fullName || seller.username || "Seller",
        amount: formatCurrency(order.amount),
        rawAmount: order.amount,
        status: order.status,
        paymentStatus: order.paymentStatus,
        createdAt: formatRelativeTime(order.createdAt),
        reservationEnds: order.expiresAt
          ? new Date(order.expiresAt).toLocaleDateString("en-NG", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })
          : "-",
      }
    })

    const lowerStatuses = filteredOrders.map((order) => normalize(order.status || ""))
    const completedOrders = lowerStatuses.filter((value) => value === "completed").length
    const pendingOrders = lowerStatuses.filter((value) => value === "pending" || value === "accepted").length
    const cancelledOrders = lowerStatuses.filter(
      (value) => value === "cancelled" || value === "rejected" || value === "expired"
    ).length

    return res.status(200).json({
      success: true,
      items: mappedOrders,
      orders: mappedOrders,
      pagination: {
        page: currentPage,
        limit,
        totalItems: totalOrders,
        totalPages,
      },
      summary: {
        totalOrders,
        completedOrders,
        pendingOrders,
        cancelledOrders,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch admin orders",
      error: error.message,
    })
  }
})

router.get("/admin/kyc", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100)
    const status = normalize(req.query.status || "")
    const search = normalize(req.query.search || "")
    const allowedStatuses = new Set(["submitted", "in_review", "verified", "rejected"])

    const query = {}
    if (status && status !== "all") {
      if (!allowedStatuses.has(status)) {
        return res.status(400).json({
          message: "Invalid KYC status filter",
          allowedStatuses: Array.from(allowedStatuses),
        })
      }
      query.status = status
    }

    const submissions = await KycSubmission.find(query)
      .sort({ submittedAt: -1, createdAt: -1 })
      .populate("user", "fullName username email avatar role kycStatus createdAt")

    const filteredSubmissions = search
      ? submissions.filter((submission) => {
          const user = submission.user || {}
          return [
            normalize(submission.businessName || ""),
            normalize(submission.officeAddress || ""),
            normalize(submission.status || ""),
            normalize(submission.diditSessionId || ""),
            normalize(user.fullName || ""),
            normalize(user.username || ""),
            normalize(user.email || ""),
          ].some((field) => field.includes(search))
        })
      : submissions

    const totalItems = filteredSubmissions.length
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1)
    const currentPage = Math.min(page, totalPages)
    const pageItems = filteredSubmissions.slice((currentPage - 1) * limit, (currentPage - 1) * limit + limit)

    const items = pageItems.map((submission) => {
      const user = submission.user || {}
      const normalizedStatus = normalize(submission.status)
      const isApproved = normalizedStatus === "verified"
      const isRejected = normalizedStatus === "rejected"

      return {
        id: submission._id.toString(),
        applicantName: user.fullName || submission.businessName || "KYC applicant",
        username: user.username || "",
        email: user.email || "",
        businessName: submission.businessName || "",
        officeAddress: submission.officeAddress || "",
        yearsExperience: submission.yearsExperience || "",
        location: submission.officeAddress || user.country || "Nigeria",
        submittedAt: formatRelativeTime(submission.submittedAt || submission.createdAt),
        rawSubmittedAt: submission.submittedAt || submission.createdAt,
        status: normalizedStatus || "submitted",
        livenessCheck: isApproved ? "passed" : isRejected ? "failed" : "pending",
        idVerification: isApproved ? "passed" : isRejected ? "failed" : "pending",
        proofOfAddress: submission.addressProof?.url
          ? "passed"
          : isApproved
          ? "passed"
          : isRejected
          ? "failed"
          : "pending",
        diditUrl: submission.diditUrl || "",
        diditSessionId: submission.diditSessionId || "",
        addressProof: submission.addressProof || null,
        userId: user._id?.toString?.() || "",
      }
    })

    const normalizedStatuses = filteredSubmissions.map((submission) => normalize(submission.status || ""))
    const pendingKyc = normalizedStatuses.filter((value) => value === "submitted" || value === "in_review").length
    const approvedKyc = normalizedStatuses.filter((value) => value === "verified").length
    const rejectedKyc = normalizedStatuses.filter((value) => value === "rejected").length

    return res.status(200).json({
      success: true,
      items,
      pagination: {
        page: currentPage,
        limit,
        totalItems,
        totalPages,
      },
      summary: {
        totalKyc: totalItems,
        pendingKyc,
        approvedKyc,
        rejectedKyc,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch admin KYC applications",
      error: error.message,
    })
  }
})

router.patch("/admin/kyc/:id/status", adminAuthMiddleware, async (req, res) => {
  try {
    const { status } = req.body
    const allowedStatuses = new Set(["in_review", "verified", "rejected"])
    const normalizedStatus = normalize(status || "")

    if (!allowedStatuses.has(normalizedStatus)) {
      return res.status(400).json({
        message: "Invalid KYC status",
        allowedStatuses: Array.from(allowedStatuses),
      })
    }

    const submission = await KycSubmission.findById(req.params.id)
    if (!submission) {
      return res.status(404).json({ message: "KYC submission not found" })
    }

    submission.status = normalizedStatus
    await submission.save()

    const userUpdate = {
      kycStatus: normalizedStatus,
      kycCurrentSubmission: submission._id,
    }

    if (normalizedStatus === "verified") {
      userUpdate.kycVerifiedAt = new Date()
    } else {
      userUpdate.kycVerifiedAt = null
    }

    await User.findByIdAndUpdate(submission.user, userUpdate)

    const updatedSubmission = await KycSubmission.findById(submission._id)
      .populate("user", "fullName username email avatar role kycStatus createdAt")

    return res.status(200).json({
      success: true,
      message: `KYC application marked as ${normalizedStatus.replace("_", " ")}`,
      submission: updatedSubmission,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update KYC application",
      error: error.message,
    })
  }
})

router.get("/admin/kyc/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const submission = await KycSubmission.findById(req.params.id)
      .populate("user", "fullName username email avatar role kycStatus createdAt")

    if (!submission) {
      return res.status(404).json({ message: "KYC submission not found" })
    }

    return res.status(200).json({
      success: true,
      submission,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch KYC application",
      error: error.message,
    })
  }
})

router.get("/admin/payments", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100)
    const status = normalize(req.query.status || "")
    const search = normalize(req.query.search || "")

    const query = {}
    if (status && status !== "all") {
      query.status = status
    }

    const transactions = await SubscriptionPayment.find(query)
      .sort({ createdAt: -1 })
      .populate("user", "fullName username")

    const filteredTransactions = search
      ? transactions.filter((txn) => {
          const user = txn.user || {}
          return [
            normalize(txn._id.toString()),
            normalize(user.fullName || ""),
            normalize(user.username || ""),
            normalize(txn.plan || ""),
            normalize(txn.status || ""),
          ].some((field) => field.includes(search))
        })
      : transactions

    const totalItems = filteredTransactions.length
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1)
    const currentPage = Math.min(page, totalPages)
    const pageItems = filteredTransactions.slice((currentPage - 1) * limit, (currentPage - 1) * limit + limit)

    const items = pageItems.map((txn) => {
      const user = txn.user || {}

      return {
        id: txn._id.toString(),
        orderId: `Subscription (${toTitleCase(txn.plan)})`, // no Order — subscription charges have none
        customer: user.fullName || user.username || "Customer",
        amount: formatCurrency(txn.amount),
        gateway: "Bachs",
        status: toTitleCase(txn.status || "successful"),
        rawStatus: txn.status || "successful",
        date: formatRelativeTime(txn.createdAt),
      }
    })

    const normalizedStatuses = filteredTransactions.map((txn) => normalize(txn.status || ""))
    const totalPayments = totalItems
    const successfulPayments = normalizedStatuses.filter((v) => v === "successful" || v === "active").length
    const pendingPayments = normalizedStatuses.filter((v) => v === "pending").length
    const failedPayments = normalizedStatuses.filter((v) => v === "failed").length
    const refundedPayments = normalizedStatuses.filter((v) => v === "refunded").length

    return res.status(200).json({
      success: true,
      items,
      pagination: { page: currentPage, limit, totalItems, totalPages },
      summary: { totalPayments, successfulPayments, pendingPayments, failedPayments, refundedPayments },
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch admin payments", error: error.message })
  }
})

router.get("/admin/listings", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 100)
    const status = normalize(req.query.status || "")
    const search = normalize(req.query.search || "")
    const allowedStatuses = new Set(["approved", "pending", "flagged", "rejected"])

    const query = {}
    if (status && status !== "all") {
      if (!allowedStatuses.has(status)) {
        return res.status(400).json({
          message: "Invalid listing moderation status",
          allowedStatuses: Array.from(allowedStatuses),
        })
      }
      query.moderationStatus = status
    }

    const properties = await Property.find(query)
      .sort({ createdAt: -1 })
      .populate("owner", "fullName username avatar role plan kycStatus")

    const filteredProperties = search
      ? properties.filter((property) => {
          const owner = property.owner || {}
          return [
            normalize(property.title || ""),
            normalize(property.description || ""),
            normalize(property.property_type || ""),
            normalize(property.listing_type || ""),
            normalize(property.moderationStatus || ""),
            normalize(formatLocationLabel(property.location)),
            normalize(owner.fullName || ""),
            normalize(owner.username || ""),
          ].some((field) => field.includes(search))
        })
      : properties

    const totalItems = filteredProperties.length
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1)
    const currentPage = Math.min(page, totalPages)
    const pageItems = filteredProperties.slice((currentPage - 1) * limit, (currentPage - 1) * limit + limit)

    const items = pageItems.map((property) => {
      const owner = property.owner || {}
      const locationLabel = formatLocationLabel(property.location)

      return {
        id: property._id.toString(),
        title: property.title || "Listing",
        description: property.description || "",
        location: locationLabel,
        owner: owner.fullName || owner.username || "Owner",
        ownerUsername: owner.username || "",
        image: property.media?.[0]?.url || "",
        price: formatCurrency(property.amount),
        rawPrice: property.amount,
        status: toTitleCase(property.moderationStatus || "approved"),
        moderationStatus: property.moderationStatus || "approved",
        listingType: toTitleCase(property.listing_type || ""),
        propertyType: toTitleCase(property.property_type || ""),
        createdAt: formatRelativeTime(property.createdAt),
        rawCreatedAt: property.createdAt,
      }
    })

    const normalizedStatuses = filteredProperties.map((property) => normalize(property.moderationStatus || "approved"))
    const totalListings = totalItems
    const approvedListings = normalizedStatuses.filter((value) => value === "approved").length
    const pendingListings = normalizedStatuses.filter((value) => value === "pending").length
    const flaggedListings = normalizedStatuses.filter((value) => value === "flagged").length
    const rejectedListings = normalizedStatuses.filter((value) => value === "rejected").length

    return res.status(200).json({
      success: true,
      items,
      pagination: {
        page: currentPage,
        limit,
        totalItems,
        totalPages,
      },
      summary: {
        totalListings,
        approvedListings,
        pendingListings,
        flaggedListings,
        rejectedListings,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch admin listings",
      error: error.message,
    })
  }
})

router.get("/admin/requests", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 100)
    const status = normalize(req.query.status || "")
    const search = normalize(req.query.search || "")
    const allowedStatuses = new Set(["all", "open", "matched", "closed", "expired"])

    if (status && !allowedStatuses.has(status)) {
      return res.status(400).json({
        message: "Invalid request status filter",
        allowedStatuses: Array.from(allowedStatuses),
      })
    }

    const requestQuery = {}
    if (status && status !== "all") {
      if (status === "matched") {
        requestQuery.status = "open"
        requestQuery.responseCount = { $gt: 0 }
      } else {
        requestQuery.status = status
      }
    }

    const requests = await Request.find(requestQuery)
      .sort({ createdAt: -1 })
      .populate("requester", "fullName username avatar role plan kycStatus")

    const filteredRequests = search
      ? requests.filter((request) => {
          const requester = request.requester || {}
          return [
            normalize(request.description || ""),
            normalize(request.category || ""),
            normalize(formatLocationLabel(request.location)),
            normalize(request.budget || ""),
            normalize(request.status || ""),
            normalize(requester.fullName || ""),
            normalize(requester.username || ""),
          ].some((field) => field.includes(search))
        })
      : requests

    const totalItems = filteredRequests.length
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1)
    const currentPage = Math.min(page, totalPages)
    const pageItems = filteredRequests.slice((currentPage - 1) * limit, (currentPage - 1) * limit + limit)

    const items = pageItems.map((request) => {
      const requester = request.requester || {}
      const locationLabel = formatLocationLabel(request.location)
      const displayStatus = mapRequestDisplayStatus(request)

      return {
        id: request._id.toString(),
        user: requester.fullName || requester.username || "Requester",
        username: requester.username || "",
        location: locationLabel,
        category: request.category || "General",
        budget: request.budget || "N/A",
        status: displayStatus,
        rawStatus: request.status || "open",
        responseCount: request.responseCount || 0,
        discussionCount: request.discussionCount || 0,
        createdAt: formatRelativeTime(request.createdAt),
        rawCreatedAt: request.createdAt,
        expiresAt: request.expiresAt
          ? new Date(request.expiresAt).toLocaleDateString("en-NG", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })
          : "-",
      }
    })

    const displayStatuses = filteredRequests.map((request) => mapRequestDisplayStatus(request))
    const totalRequests = totalItems
    const openRequests = displayStatuses.filter((value) => value === "Open").length
    const matchedRequests = displayStatuses.filter((value) => value === "Matched").length
    const closedRequests = displayStatuses.filter((value) => value === "Closed").length
    const expiredRequests = displayStatuses.filter((value) => value === "Expired").length

    return res.status(200).json({
      success: true,
      items,
      pagination: {
        page: currentPage,
        limit,
        totalItems,
        totalPages,
      },
      summary: {
        totalRequests,
        openRequests,
        matchedRequests,
        closedRequests,
        expiredRequests,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch admin requests",
      error: error.message,
    })
  }
})


// ==================================================
//  Moderation endpoints
// ==================================================

router.get("/admin/moderation", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const search = (req.query.search || "").toLowerCase();
    const status = req.query.status && req.query.status !== "all" ? req.query.status.toLowerCase() : null;
    const type = req.query.type && req.query.type !== "all" ? req.query.type.toLowerCase() : null;

    // 1. Fetch data
    const reports = await Report.find({ status: { $in: ["open", "in_review"] } })
    .populate("reporter", "fullName username");
    const properties = await Property.find({
      moderationStatus: { $in: ["pending", "flagged", "rejected"] },
    })
    .populate("owner", "fullName username");
    const flaggedRequests = await Request.find({
      moderationStatus: { $in: ["flagged", "rejected"] },
    })
    .populate("requester", "fullName username");

    // Resolve a human-readable label for each report's target before mapping.
    const reportTargetLabels = await Promise.all(
      reports.map(async (report) => {
        if (report.targetType === "property") {
          const p = await Property.findById(report.targetId).select("title")
          return p?.title || "Deleted listing"
        }
        if (report.targetType === "request") {
          const r = await Request.findById(report.targetId).select("description")
          return r?.description?.slice(0, 60) || "Deleted request"
        }
        return `Conversation ${report.targetId.toString().slice(-8)}`
      })
    )

    let flaggedItems = [
      ...reports.map((report, i) => ({
        id: `report-${report._id.toString()}`,
        type: "Report",
        target: reportTargetLabels[i],
        targetId: report.targetId,
        targetType: report.targetType,
        reason: report.reason,
        reports: 1,
        status: report.status, // raw value — kept lowercase for the filter step below
        createdAt: report.createdAt,
      })),
      ...properties.map((property) => ({
        id: `property-${property._id.toString()}`,
        type: "Property",
        target: property.title,
        targetId: property._id,
        targetType: "property",
        reason: property.moderationReasons?.[0] || "Marked for review",
        reports: property.reportsCount || 0,
        status: property.moderationStatus, // raw value — kept lowercase for the filter step below
        createdAt: property.updatedAt || property.createdAt,
      })),
      ...flaggedRequests.map((request) => ({
        id: `request-${request._id.toString()}`,
        type: "Request",
        target: request.description?.slice(0, 60) || "Flagged request",
        targetId: request._id,
        targetType: "request",
        reason: request.moderationReasons?.[0] || "Marked for review",
        reports: request.reportsCount || 0,
        status: request.moderationStatus,
        createdAt: request.updatedAt || request.createdAt,
      })),
    ]

    // 3. Apply Filters
    if (search) {
      flaggedItems = flaggedItems.filter(item => 
        item.target.toLowerCase().includes(search) || item.reason.toLowerCase().includes(search)
      );
    }
    if (status) {
      flaggedItems = flaggedItems.filter(item => item.status.toLowerCase() === status);
    }
    if (type) {
      flaggedItems = flaggedItems.filter(item => item.type.toLowerCase() === type);
    }

    // 4. Sort and Paginate
    flaggedItems.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const totalItems = flaggedItems.length;
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1);
    const paginatedItems = flaggedItems
      .slice((page - 1) * limit, page * limit)
      .map((item) => ({ ...item, status: toTitleCase(item.status) })) // title-case only at output, after filtering

    return res.status(200).json({ 
      success: true, 
      items: paginatedItems,
      pagination: { page, limit, totalItems, totalPages }
    })
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch moderation queue", error: error.message });
  }
});

// Endpoint to resolve a moderation item
router.patch("/admin/moderation/:type/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const { type, id } = req.params;
    const { action, resolutionNote } = req.body;

    if (type === "report") {
      const report = await Report.findById(id);
      if (!report) return res.status(404).json({ message: "Report not found" });

      if (action === "dismiss") {
        report.status = "dismissed";
      } else if (action === "resolve") {
        report.status = "resolved";
        report.resolutionNote = resolutionNote;

        // Cascade: a validated report ESCALATES the target for review — it does not
        // unilaterally take content down. A single resolved report should never
        // silently archive/remove something; only the dedicated Property/Request
        // action (approve/reject on that item's own card) does that.
        if (report.targetType === "property") {
          const property = await Property.findById(report.targetId).select("moderationStatus");
          if (property && property.moderationStatus === "approved") {
            await Property.findByIdAndUpdate(report.targetId, {
              moderationStatus: "flagged",
              $addToSet: { moderationReasons: "Report validated by admin" },
            });
          }
        } else if (report.targetType === "request") {
          const request = await Request.findById(report.targetId).select("moderationStatus");
          if (request && request.moderationStatus === "approved") {
            await Request.findByIdAndUpdate(report.targetId, {
              moderationStatus: "flagged",
              $addToSet: { moderationReasons: "Report validated by admin" },
            });
          }
        } else if (report.targetType === "message") {
          const conversation = await Conversation.findById(report.targetId).select("participants");
          report.metadata = { participants: conversation?.participants || [] };
        }
      } else {
        return res.status(400).json({ message: `Action '${action}' not supported for reports` });
      }
      await report.save();

    } else if (type === "property") {
      //const { action, resolutionNote } = req.body;
      const property = await Property.findById(id);
      if (!property) return res.status(404).json({ message: "Property not found" });

      let cascadeReportStatus;
      if (action === "approve" || action === "dismiss") {
        property.moderationStatus = "approved";
        property.reportsCount = 0;
        property.moderationReasons = [];
        cascadeReportStatus = "dismissed"; // content was fine — the complaints about it weren't valid
      } else if (action === "reject" || action === "remove") {
        property.moderationStatus = "rejected";
        property.status = "archived";
        cascadeReportStatus = "resolved"; // content was bad — the complaints were valid
      } else {
        return res.status(400).json({ message: `Action '${action}' not supported for properties` });
      }
      await property.save();

      // Close out every still-open Report pointing at this property, so acting on
      // the auto-flagged card doesn't leave its underlying complaints stuck at "open".
      await Report.updateMany(
        { targetType: "property", targetId: property._id, status: { $in: ["open", "in_review"] } },
        { $set: { status: cascadeReportStatus, ...(resolutionNote ? { resolutionNote } : {}) } }
      );

    } else if (type === "request") {
      const request = await Request.findById(id);
      if (!request) return res.status(404).json({ message: "Request not found" });

      let cascadeReportStatus;
      if (action === "approve" || action === "dismiss") {
        request.moderationStatus = "approved";
        request.reportsCount = 0;
        request.moderationReasons = [];
        cascadeReportStatus = "dismissed";
      } else if (action === "reject" || action === "remove") {
        request.moderationStatus = "rejected";
        request.status = "removed";
        cascadeReportStatus = "resolved";
      } else {
        return res.status(400).json({ message: `Action '${action}' not supported for requests` });
      }
      await request.save();

      await Report.updateMany(
        { targetType: "request", targetId: request._id, status: { $in: ["open", "in_review"] } },
        { $set: { status: cascadeReportStatus, ...(resolutionNote ? { resolutionNote } : {}) } }
      );
    } else {
        return res.status(400).json({ message: "Invalid moderation type" });
    }

    return res.status(200).json({ success: true, message: "Action completed" });
  } catch (error) {
    return res.status(500).json({ message: "Failed to perform moderation action", error: error.message });
  }
})

router.get("/admin/users", adminAuthMiddleware, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100)
    const search = (req.query.search || "").trim()
    const skip = (page - 1) * limit

    const filter = {}
    if (search) {
      const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
      filter.$or = [
        { fullName: searchRegex },
        { email: searchRegex },
        { username: searchRegex },
      ]
    }

    const [totalUsers, users] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select(
          "fullName email username phone avatar country role plan status kycStatus emailVerified createdAt updatedAt"
        )
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
    ])

    return res.status(200).json({
      success: true,
      users,
      pagination: {
        totalUsers,
        page,
        limit,
        totalPages: Math.max(Math.ceil(totalUsers / limit), 1),
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch users",
      error: error.message,
    })
  }
})

router.get("/admin/users/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select(
      "fullName email username phone bio avatar country role plan status kycStatus emailVerified kycCurrentSubmission kycVerifiedAt blockedUsers createdAt updatedAt"
    )

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    const [followersCount, followingCount] = await Promise.all([
      Follow.countDocuments({ following: user._id }),
      Follow.countDocuments({ follower: user._id }),
    ])

    return res.status(200).json({
      success: true,
      user,
      followersCount,
      followingCount,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch user details",
      error: error.message,
    })
  }
})

router.patch("/admin/users/:id/status", adminAuthMiddleware, async (req, res) => {
  try {
    const { status } = req.body
    const allowedStatuses = ["active", "suspended", "deactivated"]

    if (!status || !allowedStatuses.includes(status)) {
      return res.status(400).json({
        message: "A valid status is required",
        allowedStatuses,
      })
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $set: { status } },
      { new: true }
    ).select("fullName email username status role plan emailVerified kycStatus updatedAt")

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    return res.status(200).json({
      success: true,
      message: "User status updated successfully",
      user,
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to update user status",
      error: error.message,
    })
  }
})

router.delete("/admin/users/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("_id fullName email username")

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    const [ownedProperties, ownedRequests, userConversations, authoredComments, authoredDiscussions, userOrders] = await Promise.all([
      Property.find({ owner: user._id }).select("_id"),
      Request.find({ requester: user._id }).select("_id"),
      Conversation.find({ participants: user._id }).select("_id"),
      Comment.find({ author: user._id }).select("_id"),
      Discussion.find({ author: user._id }).select("_id"),
      Order.find({ $or: [{ buyer: user._id }, { seller: user._id }] }).select("_id"),
    ])

    const propertyIds = ownedProperties.map((property) => property._id)
    const requestIds = ownedRequests.map((request) => request._id)
    const conversationIds = userConversations.map((conversation) => conversation._id)
    const commentIds = authoredComments.map((comment) => comment._id)
    const discussionIds = authoredDiscussions.map((discussion) => discussion._id)
    const orderIds = userOrders.map((order) => order._id)

    await Promise.allSettled([
      Follow.deleteMany({ $or: [{ follower: user._id }, { following: user._id }] }),
      Property.deleteMany({ owner: user._id }),
      Request.deleteMany({ requester: user._id }),
      Comment.deleteMany({ author: user._id }),
      Discussion.deleteMany({ author: user._id }),
      RequestResponse.deleteMany({ author: user._id }),
      Comment.deleteMany({ property: { $in: propertyIds } }),
      Discussion.deleteMany({ request: { $in: requestIds } }),
      RequestResponse.deleteMany({ request: { $in: requestIds } }),
      Order.deleteMany({
        $or: [
          { buyer: user._id },
          { seller: user._id },
          { property: { $in: propertyIds } },
        ],
      }),
      Bookmark.deleteMany({
        $or: [
          { user: user._id },
          { targetType: "Property", targetId: { $in: propertyIds } },
          { targetType: "Request", targetId: { $in: requestIds } },
          { targetType: "Comment", targetId: { $in: commentIds } },
          { targetType: "Discussion", targetId: { $in: discussionIds } },
        ],
      }),
      Notification.deleteMany({
        $or: [
          { recipient: user._id },
          { sender: user._id },
          { targetType: "Property", targetId: { $in: propertyIds } },
          { targetType: "Request", targetId: { $in: requestIds } },
          { targetType: "Order", targetId: { $in: orderIds } },
          { targetType: "Comment", targetId: { $in: commentIds } },
          { targetType: "Discussion", targetId: { $in: discussionIds } },
        ],
      }),
      Report.deleteMany({
        $or: [
          { reporter: user._id },
          { reviewedBy: user._id },
          { targetType: "user", targetId: user._id },
          { targetType: "property", targetId: { $in: propertyIds } },
          { targetType: "request", targetId: { $in: requestIds } },
          { targetType: "order", targetId: { $in: orderIds } },
        ],
      }),
      Message.deleteMany({ sender: user._id }),
      Message.deleteMany({ conversation: { $in: conversationIds } }),
      Conversation.deleteMany({ _id: { $in: conversationIds } }),
    ])

    await User.findByIdAndDelete(user._id)

    return res.status(200).json({
      success: true,
      message: "User deleted successfully",
    })
  } catch (error) {
    return res.status(500).json({
      message: "Failed to delete user",
      error: error.message,
    })
  }
})
 
module.exports = router
