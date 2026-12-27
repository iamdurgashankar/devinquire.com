const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");
const Razorpay = require("razorpay");
const db = require("./db");
const emailSender = require("./email");
const { getClientIP } = require("./auth");

const router = express.Router();

const PAYMENT_PLANS = {
  consultation: {
    id: "consultation",
    label: "1:1 Technical Consultation",
    shortLabel: "Consultation",
    amountRupees: 399,
    amountPaise: 39900,
    currency: "INR",
    displayPrice: "₹399/-",
    linkEnvKey: "RAZORPAY_CONSULTATION_PAYMENT_LINK",
    description:
      "Dedicated 45-minute 1-on-1 architecture review, tech-stack roadmap, and strategy consultation with DevInquire senior engineers.",
  },
  service_confirmation: {
    id: "service_confirmation",
    label: "Service Booking Confirmation",
    shortLabel: "Service Confirmation",
    amountRupees: 99,
    amountPaise: 9900,
    currency: "INR",
    displayPrice: "₹99/-",
    linkEnvKey: "RAZORPAY_SERVICE_CONFIRMATION_PAYMENT_LINK",
    description:
      "Priority service slot confirmation and immediate onboarding initiation with the DevInquire engineering studio.",
  },
};

const ENV_PATHS = [
  path.join(__dirname, ".env"),
  path.join(__dirname, "../.env"),
];

const DASHBOARD_STORE_PATH = path.join(
  __dirname,
  "../../devinquire-dashboard/server/data/local-db.json"
);

function isPlaceholder(val) {
  if (!val || typeof val !== "string") return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return (
    trimmed.includes("REPLACE_WITH") ||
    trimmed === "rzp_test_..." ||
    trimmed === "rzp_live_..."
  );
}

/**
 * Live-reads an env variable from process.env or directly from .env files
 * so newly added Razorpay keys take effect immediately without requiring a restart.
 */
function getLiveSecret(key) {
  const current = process.env[key];
  if (!isPlaceholder(current)) {
    return current.trim();
  }

  for (const envPath of ENV_PATHS) {
    try {
      if (fs.existsSync(envPath)) {
        const parsed = dotenv.parse(fs.readFileSync(envPath, "utf8"));
        if (parsed[key] && !isPlaceholder(parsed[key])) {
          process.env[key] = parsed[key].trim();
          return process.env[key];
        }
      }
    } catch {
      // ignore read errors
    }
  }

  try {
    if (fs.existsSync(DASHBOARD_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DASHBOARD_STORE_PATH, "utf8"));
      const rzpCfg = parsed?.settings?.razorpay_config || {};
      if (key === "RAZORPAY_KEY_ID" && !isPlaceholder(rzpCfg.keyId)) {
        return rzpCfg.keyId.trim();
      }
      if (key === "RAZORPAY_KEY_SECRET" && !isPlaceholder(rzpCfg.keySecret)) {
        return rzpCfg.keySecret.trim();
      }
      if (
        key === "RAZORPAY_WEBHOOK_SECRET" &&
        !isPlaceholder(rzpCfg.webhookSecret)
      ) {
        return rzpCfg.webhookSecret.trim();
      }
    }
  } catch {
    // ignore dashboard store read errors
  }

  return "";
}

function getRazorpayClient() {
  const keyId = getLiveSecret("RAZORPAY_KEY_ID");
  const keySecret = getLiveSecret("RAZORPAY_KEY_SECRET");
  if (!keyId || !keySecret) return null;
  return {
    keyId,
    keySecret,
    client: new Razorpay({ key_id: keyId, key_secret: keySecret }),
  };
}

function getPlanPaymentLink(plan) {
  return getLiveSecret(plan.linkEnvKey) || "";
}

function verifyRazorpaySignature(orderId, paymentId, signature, keySecret) {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signature).trim(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function validateCheckoutInput(body) {
  const errors = [];
  const planType = String(body?.planType || "").trim();

  if (!PAYMENT_PLANS[planType]) {
    errors.push(
      "Invalid payment option. Choose 'consultation' (₹399/-) or 'service_confirmation' (₹99/-)."
    );
  }

  const name = String(body?.name || "").trim();
  if (name.length < 2 || name.length > 100) {
    errors.push("Full name must be between 2 and 100 characters.");
  }

  const email = String(body?.email || "")
    .trim()
    .toLowerCase();
  const emailRegex = /^[A-Za-z0-9._%-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  if (!email || !emailRegex.test(email) || email.length > 255) {
    errors.push("Please provide a valid email address.");
  }

  const phone = body?.phone ? String(body.phone).trim() : "";
  if (phone) {
    const digits = phone.replace(/[^0-9]/g, "");
    if (digits.length < 7 || digits.length > 15) {
      errors.push("Please enter a valid phone number (7–15 digits).");
    }
  }

  const service = body?.service ? String(body.service).trim() : "";
  if (planType === "service_confirmation" && !service) {
    errors.push("Please select the service you want to confirm.");
  }
  if (service.length > 200) {
    errors.push("Service name must be under 200 characters.");
  }

  const company = body?.company ? String(body.company).trim() : "";
  if (company.length > 200) {
    errors.push("Company name must be under 200 characters.");
  }

  const notes =
    body?.message || body?.notes
      ? String(body.message || body.notes).trim()
      : "";
  if (notes.length > 5000) {
    errors.push("Project notes must be under 5000 characters.");
  }

  return {
    valid: errors.length === 0,
    message: errors.join(" "),
    sanitized: {
      planType,
      inquiryId: body?.inquiryId ? String(body.inquiryId).trim() : null,
      name,
      email,
      phone: phone || null,
      company: company || null,
      service: service || null,
      timeline: body?.timeline
        ? String(body.timeline).trim().slice(0, 100)
        : null,
      subject: body?.subject
        ? String(body.subject).trim().slice(0, 200)
        : null,
      formSource: body?.formSource
        ? String(body.formSource).trim().slice(0, 100)
        : "Contact Form",
      notes: notes || null,
    },
  };
}

/**
 * Dispatches inquiry + email notifications once for a confirmed Razorpay payment.
 */
async function notifyConfirmedOrder(effectiveRecord, plan) {
  const amountLabel = `₹${Math.round(
    (Number(effectiveRecord.amount) || plan.amountPaise) / 100
  )}/-`;
  const subjectLine =
    plan.id === "consultation"
      ? `[PAID ${amountLabel}] 1:1 Technical Consultation`
      : `[PAID ${amountLabel}] Service Confirmation: ${
          effectiveRecord.service_name || "Selected Service"
        }`;
  const fullMessage = [
    `Razorpay Payment Confirmed: ${amountLabel} (${plan.label})`,
    effectiveRecord.service_name
      ? `Service: ${effectiveRecord.service_name}`
      : null,
    effectiveRecord.razorpay_payment_id
      ? `Razorpay Payment ID: ${effectiveRecord.razorpay_payment_id}`
      : null,
    effectiveRecord.razorpay_order_id
      ? `Razorpay Order ID: ${effectiveRecord.razorpay_order_id}`
      : null,
    effectiveRecord.notes
      ? `\nProject Brief / Notes:\n${effectiveRecord.notes}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    await db.query(
      `INSERT INTO contact_submissions
       (name, email, phone, company, service, subject, message, status, priority, response_sent)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'new', 'high', 0)`,
      [
        effectiveRecord.customer_name,
        effectiveRecord.customer_email,
        effectiveRecord.customer_phone,
        effectiveRecord.company,
        effectiveRecord.service_name || plan.label,
        subjectLine,
        fullMessage,
      ]
    );
  } catch (csErr) {
    console.warn("[Payment] contact_submissions log warning:", csErr.message);
  }

  try {
    const dashBase = (
      process.env.DASHBOARD_API_URL ||
      (process.env.NODE_ENV === "production"
        ? "https://dashboard.devinquire.com/api/public"
        : "http://localhost:8001/api/public")
    ).replace(/\/$/, "");
    let parsedPayload = {};
    if (effectiveRecord.form_payload) {
      try {
        parsedPayload =
          typeof effectiveRecord.form_payload === "string"
            ? JSON.parse(effectiveRecord.form_payload)
            : effectiveRecord.form_payload;
      } catch {
        parsedPayload = {};
      }
    }
    await fetch(`${dashBase}/payment_confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inquiry_id:
          effectiveRecord.inquiry_id || parsedPayload.inquiryId || undefined,
        name: effectiveRecord.customer_name,
        email: effectiveRecord.customer_email,
        phone: effectiveRecord.customer_phone,
        company: effectiveRecord.company,
        service: effectiveRecord.service_name || plan.label,
        timeline: parsedPayload.timeline || "",
        subject: subjectLine,
        message: fullMessage,
        form_source: parsedPayload.formSource || "Razorpay Pre-Booking",
        payment_status: "paid",
        payment_plan: plan.id,
        payment_amount: Math.round(
          (Number(effectiveRecord.amount) || plan.amountPaise) / 100
        ),
        payment_currency: String(
          effectiveRecord.currency || "INR"
        ).toUpperCase(),
        payment_reference:
          effectiveRecord.razorpay_payment_id ||
          effectiveRecord.razorpay_order_id ||
          "",
        paid_at: effectiveRecord.paid_at
          ? new Date(effectiveRecord.paid_at).toISOString()
          : new Date().toISOString(),
        form_payload: parsedPayload,
      }),
    });
  } catch {
    // non-fatal if dashboard server is offline
  }

  emailSender.sendPaymentNotification(effectiveRecord).catch((err) => {
    console.warn("[Payment] Notification email warning:", err.message);
  });
}

/**
 * Idempotently marks a Razorpay order/payment as paid and dispatches notifications once.
 */
async function fulfillRazorpayPayment({
  orderId,
  paymentId,
  signature = null,
  amountPaise = null,
  currency = "INR",
  notes = {},
  customerEmail = "",
  customerPhone = null,
  customerName = "Client",
  inquiryId = null,
}) {
  if (!orderId && !paymentId) return null;

  const meta = notes || {};
  const refId = meta.payment_db_id ? parseInt(meta.payment_db_id, 10) : null;
  const planType = PAYMENT_PLANS[meta.plan_type]
    ? meta.plan_type
    : Number(amountPaise) === 9900
      ? "service_confirmation"
      : "consultation";
  const plan = PAYMENT_PLANS[planType];

  let paymentRow = null;
  let shouldNotify = false;

  try {
    let existingRows = [];
    if (orderId) {
      [existingRows] = await db.query(
        refId
          ? "SELECT * FROM payments WHERE razorpay_order_id = ? OR id = ? ORDER BY (razorpay_order_id = ?) DESC LIMIT 1"
          : "SELECT * FROM payments WHERE razorpay_order_id = ? LIMIT 1",
        refId ? [orderId, refId, orderId] : [orderId]
      );
    } else if (paymentId) {
      [existingRows] = await db.query(
        "SELECT * FROM payments WHERE razorpay_payment_id = ? LIMIT 1",
        [paymentId]
      );
    }

    if (existingRows.length > 0) {
      paymentRow = existingRows[0];
      await db.query(
        `UPDATE payments
         SET payment_status = 'paid',
             razorpay_order_id = COALESCE(razorpay_order_id, ?),
             razorpay_payment_id = COALESCE(?, razorpay_payment_id),
             razorpay_signature = COALESCE(?, razorpay_signature),
             paid_at = COALESCE(paid_at, NOW())
         WHERE id = ?`,
        [orderId || null, paymentId || null, signature || null, paymentRow.id]
      );

      const [claimResult] = await db.query(
        "UPDATE payments SET notified = 1 WHERE id = ? AND notified = 0",
        [paymentRow.id]
      );
      shouldNotify = claimResult && claimResult.affectedRows === 1;

      const [updatedRows] = await db.query(
        "SELECT * FROM payments WHERE id = ? LIMIT 1",
        [paymentRow.id]
      );
      if (updatedRows.length > 0) paymentRow = updatedRows[0];
    } else {
      const [insertRes] = await db.query(
        `INSERT INTO payments
         (plan_type, service_name, customer_name, customer_email, customer_phone, company, notes,
          amount, currency, razorpay_order_id, razorpay_payment_id, razorpay_signature, payment_status, notified, inquiry_id, paid_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', 1, ?, NOW())`,
        [
          planType,
          meta.service_name || null,
          meta.customer_name || customerName || "Client",
          meta.customer_email || customerEmail || "",
          meta.customer_phone || customerPhone || null,
          meta.company || null,
          meta.notes || null,
          amountPaise || plan.amountPaise,
          String(currency || plan.currency).toLowerCase(),
          orderId || null,
          paymentId || null,
          signature || null,
          inquiryId || meta.inquiry_id || null,
        ]
      );
      shouldNotify = true;
      const [insertedRows] = await db.query(
        "SELECT * FROM payments WHERE id = ? LIMIT 1",
        [insertRes.insertId]
      );
      paymentRow = insertedRows[0] || null;
    }
  } catch (dbErr) {
    console.warn("[Payment] DB fulfillment warning:", dbErr.message);
  }

  const effectiveRecord = paymentRow || {
    id: refId || null,
    inquiry_id: inquiryId || meta.inquiry_id || null,
    plan_type: planType,
    service_name: meta.service_name || null,
    customer_name: meta.customer_name || customerName || "Client",
    customer_email: meta.customer_email || customerEmail || "",
    customer_phone: meta.customer_phone || customerPhone || null,
    company: meta.company || null,
    notes: meta.notes || null,
    amount: amountPaise || plan.amountPaise,
    currency: String(currency || plan.currency).toLowerCase(),
    razorpay_order_id: orderId || null,
    razorpay_payment_id: paymentId || null,
    razorpay_signature: signature || null,
    payment_status: "paid",
    paid_at: new Date().toISOString(),
  };

  if (shouldNotify) {
    await notifyConfirmedOrder(effectiveRecord, plan);
  }

  return effectiveRecord;
}

/**
 * GET /api/payment/plans
 */
router.get("/plans", (req, res) => {
  const keyId = getLiveSecret("RAZORPAY_KEY_ID");
  const keySecret = getLiveSecret("RAZORPAY_KEY_SECRET");
  const hasKeys = Boolean(keyId && keySecret);
  const plans = Object.values(PAYMENT_PLANS).map((p) => ({
    id: p.id,
    label: p.label,
    shortLabel: p.shortLabel,
    amountRupees: p.amountRupees,
    amountPaise: p.amountPaise,
    currency: p.currency,
    displayPrice: p.displayPrice,
    description: p.description,
    paymentLink: getPlanPaymentLink(p) || null,
  }));

  res.json({
    success: true,
    gateway: "razorpay",
    razorpayConfigured: hasKeys,
    keyId: hasKeys ? keyId : null,
    mode: hasKeys
      ? "razorpay_checkout"
      : plans.some((p) => p.paymentLink)
        ? "payment_link"
        : "not_configured",
    currency: "INR",
    plans,
  });
});

/**
 * POST /api/payment/create-order (and /api/create-order)
 */
router.post("/create-order", async (req, res) => {
  const ip = getClientIP(req);
  const body = req.body || {};
  const isDirectAmountOrder =
    !body.planType && body.amount !== undefined && body.amount !== null;

  let plan = PAYMENT_PLANS.consultation;
  let sanitized = null;
  let orderAmountPaise = 0;
  let orderCurrency = "INR";
  let customReceipt = "";

  if (isDirectAmountOrder) {
    const parsedAmount = Number(body.amount);
    if (!Number.isInteger(parsedAmount) || parsedAmount < 100) {
      return res.status(400).json({
        success: false,
        message: "Amount must be an integer of at least 100 paise (₹1.00).",
      });
    }
    orderAmountPaise = parsedAmount;
    orderCurrency = String(body.currency || "INR").trim().toUpperCase();
    customReceipt = String(body.receipt || `rcpt_${Date.now()}`)
      .trim()
      .slice(0, 40);
    if (parsedAmount === PAYMENT_PLANS.service_confirmation.amountPaise) {
      plan = PAYMENT_PLANS.service_confirmation;
    }
    sanitized = {
      planType: plan.id,
      inquiryId: body.inquiryId ? String(body.inquiryId).trim() : null,
      name: String(body.name || "Website Client").trim().slice(0, 100),
      email: String(body.email || "contact@devinquire.com").trim().toLowerCase(),
      phone: body.phone ? String(body.phone).trim() : null,
      company: body.company ? String(body.company).trim() : null,
      service: body.service ? String(body.service).trim() : plan.label,
      timeline: null,
      subject: null,
      formSource: "Razorpay Checkout",
      notes: body.notes ? String(body.notes).trim().slice(0, 5000) : null,
    };
  } else {
    const validation = validateCheckoutInput(body);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message,
      });
    }
    sanitized = validation.sanitized;
    plan = PAYMENT_PLANS[sanitized.planType];
    orderAmountPaise = plan.amountPaise;
    orderCurrency = plan.currency;
    if (orderAmountPaise < 100) {
      return res.status(400).json({
        success: false,
        message: "Minimum Razorpay order amount is 100 paise.",
      });
    }
  }

  const rzp = getRazorpayClient();

  let paymentDbId = null;
  const formPayloadStr = JSON.stringify({
    inquiryId: sanitized.inquiryId,
    name: sanitized.name,
    email: sanitized.email,
    phone: sanitized.phone,
    company: sanitized.company,
    service: sanitized.service,
    timeline: sanitized.timeline,
    subject: sanitized.subject,
    formSource: sanitized.formSource,
    notes: sanitized.notes,
  });

  try {
    const [result] = await db.query(
      `INSERT INTO payments
       (plan_type, service_name, customer_name, customer_email, customer_phone, company, notes, amount, currency, payment_status, ip_address, inquiry_id, form_payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [
        plan.id,
        sanitized.service,
        sanitized.name,
        sanitized.email,
        sanitized.phone,
        sanitized.company,
        sanitized.notes,
        orderAmountPaise,
        orderCurrency.toLowerCase(),
        ip,
        sanitized.inquiryId,
        formPayloadStr,
      ]
    );
    paymentDbId = result?.insertId || null;
  } catch (dbErr) {
    console.warn("[Payment] Initial DB insert warning:", dbErr.message);
  }

  if (!rzp) {
    const paymentLink = getPlanPaymentLink(plan);
    if (paymentLink) {
      return res.json({
        success: true,
        url: paymentLink,
        paymentId: paymentDbId,
        mode: "payment_link",
      });
    }

    return res.status(503).json({
      success: false,
      code: "RAZORPAY_NOT_CONFIGURED",
      message:
        "Razorpay payment gateway is not configured yet. Please set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in your server .env file.",
    });
  }

  try {
    const receiptId =
      customReceipt ||
      `di_${plan.id === "consultation" ? "con" : "svc"}_${
        paymentDbId || Date.now()
      }`.slice(0, 40);

    const orderNotes = {
      payment_db_id: paymentDbId ? String(paymentDbId) : "",
      inquiry_id: sanitized.inquiryId ? String(sanitized.inquiryId) : "",
      plan_type: plan.id,
      service_name: (sanitized.service || "").slice(0, 200),
      customer_name: sanitized.name.slice(0, 100),
      customer_email: sanitized.email.slice(0, 200),
      customer_phone: (sanitized.phone || "").slice(0, 30),
      company: (sanitized.company || "").slice(0, 200),
      form_source: (sanitized.formSource || "Contact Form").slice(0, 100),
    };

    const order = await rzp.client.orders.create({
      amount: orderAmountPaise,
      currency: orderCurrency,
      receipt: receiptId,
      notes: orderNotes,
    });

    if (paymentDbId) {
      await db
        .query("UPDATE payments SET razorpay_order_id = ? WHERE id = ?", [
          order.id,
          paymentDbId,
        ])
        .catch(() => {});
    }

    return res.json({
      success: true,
      mode: "razorpay_checkout",
      keyId: rzp.keyId,
      order_id: order.id,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      paymentDbId,
      planType: plan.id,
      planLabel: plan.label,
      description:
        plan.id === "service_confirmation" && sanitized.service
          ? `${plan.label} — ${sanitized.service}`
          : plan.label,
      prefill: {
        name: sanitized.name,
        email: sanitized.email,
        contact: sanitized.phone || "",
      },
      notes: orderNotes,
    });
  } catch (rzpErr) {
    const statusCode =
      rzpErr?.statusCode === 401
        ? 401
        : rzpErr?.statusCode === 400
          ? 400
          : 500;
    const errMsg =
      rzpErr?.error?.description ||
      rzpErr?.message ||
      "Unable to initialize Razorpay order. Please check your Razorpay API keys.";
    console.error("[Payment] Razorpay order creation error:", errMsg);
    if (paymentDbId) {
      await db
        .query("UPDATE payments SET payment_status = 'failed' WHERE id = ?", [
          paymentDbId,
        ])
        .catch(() => {});
    }
    return res.status(statusCode).json({
      success: false,
      message: errMsg,
    });
  }
});

/**
 * POST /api/payment/verify-payment
 * Verifies Razorpay Checkout handler payload (razorpay_order_id, razorpay_payment_id, razorpay_signature).
 */
router.post("/verify-payment", async (req, res) => {
  const body = req.body || {};
  const orderId = String(body.razorpay_order_id || "").trim();
  const paymentId = String(body.razorpay_payment_id || "").trim();
  const signature = String(body.razorpay_signature || "").trim();
  const planHint = String(body.planType || "consultation").trim();

  if (!orderId || !paymentId || !signature) {
    return res.status(400).json({
      success: false,
      message:
        "Missing Razorpay verification fields (razorpay_order_id, razorpay_payment_id, razorpay_signature).",
    });
  }

  const rzp = getRazorpayClient();
  if (!rzp) {
    return res.status(503).json({
      success: false,
      message: "Razorpay keys are not configured on the server.",
    });
  }

  const isValid = verifyRazorpaySignature(
    orderId,
    paymentId,
    signature,
    rzp.keySecret
  );
  if (!isValid) {
    return res.status(400).json({
      success: false,
      message: "Invalid Razorpay payment signature. Verification rejected.",
    });
  }

  const formData = body.formData || {};
  const plan = PAYMENT_PLANS[planHint] || PAYMENT_PLANS.consultation;

  let orderDetails = null;
  try {
    orderDetails = await rzp.client.orders.fetch(orderId);
  } catch {
    // non-fatal; DB + signature already verified
  }

  const record = await fulfillRazorpayPayment({
    orderId,
    paymentId,
    signature,
    amountPaise: orderDetails?.amount || plan.amountPaise,
    currency: orderDetails?.currency || "INR",
    notes: {
      ...(orderDetails?.notes || {}),
      plan_type: orderDetails?.notes?.plan_type || plan.id,
      service_name: formData.service || orderDetails?.notes?.service_name || "",
      customer_name:
        formData.name || orderDetails?.notes?.customer_name || "Client",
      customer_email:
        formData.email || orderDetails?.notes?.customer_email || "",
      customer_phone:
        formData.phone || orderDetails?.notes?.customer_phone || "",
      company: formData.company || orderDetails?.notes?.company || "",
      notes: formData.message || formData.notes || "",
      inquiry_id: body.inquiryId || formData.inquiryId || "",
    },
    customerName: formData.name || "Client",
    customerEmail: formData.email || "",
    customerPhone: formData.phone || null,
    inquiryId: body.inquiryId || formData.inquiryId || null,
  });

  const resolvedPlan =
    PAYMENT_PLANS[record?.plan_type] ||
    PAYMENT_PLANS[planHint] ||
    PAYMENT_PLANS.consultation;

  return res.json({
    success: true,
    data: {
      orderId,
      paymentId,
      transactionId: paymentId,
      inquiryId: record?.inquiry_id || body.inquiryId || null,
      paymentStatus: "paid",
      isPaid: true,
      planType: resolvedPlan.id,
      planLabel: resolvedPlan.label,
      serviceName: record?.service_name || formData.service || null,
      amountRupees: Math.round(
        (Number(record?.amount) || resolvedPlan.amountPaise) / 100
      ),
      currency: String(record?.currency || "INR").toUpperCase(),
      customerName: record?.customer_name || formData.name || "Client",
      customerEmail: record?.customer_email || formData.email || "",
      customerPhone: record?.customer_phone || formData.phone || null,
      company: record?.company || formData.company || null,
      paidAt: record?.paid_at || new Date().toISOString(),
    },
  });
});

/**
 * GET /api/payment/verify-payment?order_id=...&payment_id=...&plan=...
 * Used by /payment/status when refreshed or navigated to directly.
 */
router.get("/verify-payment", async (req, res) => {
  const orderId = String(req.query.order_id || "").trim();
  const paymentId = String(req.query.payment_id || "").trim();
  const planHint = String(req.query.plan || "consultation").trim();

  if (!orderId && !paymentId) {
    return res.status(400).json({
      success: false,
      message: "Razorpay order_id or payment_id is required.",
    });
  }

  let record = null;
  try {
    if (orderId) {
      const [rows] = await db.query(
        "SELECT * FROM payments WHERE razorpay_order_id = ? LIMIT 1",
        [orderId]
      );
      record = rows[0] || null;
    } else if (paymentId) {
      const [rows] = await db.query(
        "SELECT * FROM payments WHERE razorpay_payment_id = ? LIMIT 1",
        [paymentId]
      );
      record = rows[0] || null;
    }
  } catch (dbErr) {
    console.warn("[Payment] Verify status lookup warning:", dbErr.message);
  }

  const rzp = getRazorpayClient();
  if ((!record || record.payment_status !== "paid") && rzp && paymentId) {
    try {
      const paymentObj = await rzp.client.payments.fetch(paymentId);
      if (
        paymentObj &&
        (paymentObj.status === "captured" || paymentObj.status === "authorized")
      ) {
        record = await fulfillRazorpayPayment({
          orderId: paymentObj.order_id || orderId,
          paymentId: paymentObj.id,
          amountPaise: paymentObj.amount,
          currency: paymentObj.currency,
          notes: paymentObj.notes || {},
          customerEmail: paymentObj.email || "",
          customerPhone: paymentObj.contact || null,
        });
      }
    } catch {
      // ignore if payment fetch fails
    }
  }

  if (!record) {
    return res.status(404).json({
      success: false,
      message: "Payment record not found.",
    });
  }

  const plan =
    PAYMENT_PLANS[record.plan_type] ||
    PAYMENT_PLANS[planHint] ||
    PAYMENT_PLANS.consultation;
  const isPaid = record.payment_status === "paid";

  return res.json({
    success: true,
    data: {
      orderId: record.razorpay_order_id || orderId,
      paymentId: record.razorpay_payment_id || paymentId,
      transactionId:
        record.razorpay_payment_id || record.razorpay_order_id || paymentId,
      inquiryId: record.inquiry_id || null,
      paymentStatus: record.payment_status,
      isPaid,
      planType: plan.id,
      planLabel: plan.label,
      serviceName: record.service_name || null,
      amountRupees: Math.round(
        (Number(record.amount) || plan.amountPaise) / 100
      ),
      currency: String(record.currency || "INR").toUpperCase(),
      customerName: record.customer_name || "Client",
      customerEmail: record.customer_email || "",
      customerPhone: record.customer_phone || null,
      company: record.company || null,
      paidAt: record.paid_at || new Date().toISOString(),
    },
  });
});

/**
 * Raw body webhook handler for Razorpay events: POST /api/payment/webhook
 */
async function handleWebhook(req, res) {
  const webhookSecret = getLiveSecret("RAZORPAY_WEBHOOK_SECRET");
  const isProd = process.env.NODE_ENV === "production";
  const rawBody = Buffer.isBuffer(req.body)
    ? req.body.toString("utf8")
    : JSON.stringify(req.body || {});

  if (webhookSecret) {
    const signature = req.headers["x-razorpay-signature"];
    if (!signature) {
      return res
        .status(400)
        .json({ success: false, message: "Missing X-Razorpay-Signature header" });
    }
    const expected = crypto
      .createHmac("sha256", webhookSecret)
      .update(rawBody)
      .digest("hex");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(String(signature).trim(), "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Razorpay webhook signature" });
    }
  } else if (isProd) {
    return res.status(500).json({
      success: false,
      message: "RAZORPAY_WEBHOOK_SECRET is required in production.",
    });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return res
      .status(400)
      .json({ success: false, message: "Invalid JSON webhook payload" });
  }

  try {
    const eventName = event?.event || "";
    const paymentEntity = event?.payload?.payment?.entity || null;
    const orderEntity = event?.payload?.order?.entity || null;

    if (eventName === "payment.captured" || eventName === "order.paid") {
      const entity = paymentEntity || {};
      const orderId = entity.order_id || orderEntity?.id || "";
      const paymentId = entity.id || "";
      if (orderId || paymentId) {
        await fulfillRazorpayPayment({
          orderId,
          paymentId,
          amountPaise: entity.amount || orderEntity?.amount,
          currency: entity.currency || orderEntity?.currency || "INR",
          notes: entity.notes || orderEntity?.notes || {},
          customerEmail: entity.email || "",
          customerPhone: entity.contact || null,
        });
      }
    } else if (eventName === "payment.failed" && paymentEntity?.order_id) {
      await db
        .query(
          "UPDATE payments SET payment_status = 'failed' WHERE razorpay_order_id = ?",
          [paymentEntity.order_id]
        )
        .catch(() => {});
    }

    return res.json({ received: true });
  } catch (err) {
    console.error("[Payment][Webhook] Handler error:", err.message);
    return res
      .status(500)
      .json({ success: false, message: "Webhook processing failed" });
  }
}

router.handleWebhook = handleWebhook;
router.PAYMENT_PLANS = PAYMENT_PLANS;

module.exports = router;
