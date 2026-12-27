import { API_BASE } from "../config";

export const PAYMENT_PLANS = {
  consultation: {
    id: "consultation",
    label: "1:1 Project Clarity Call",
    shortLabel: "1:1 Consultation",
    amountRupees: 399,
    displayPrice: "₹399/-",
    badge: "45-Min Expert Roadmap Session",
    description:
      "Map out your idea, right tech stack, timeline & honest budget live with a senior engineer.",
    highlights: [
      "45-Min 1:1 Video Strategy Chat",
      "Clear Roadmap & Tech Blueprint",
      "Honest Timeline & Budget Plan",
    ],
  },
  service_confirmation: {
    id: "service_confirmation",
    label: "Priority Kickoff Pass",
    shortLabel: "Service Confirmation",
    amountRupees: 99,
    displayPrice: "₹99/-",
    badge: "Instant Slot Reservation",
    description:
      "Confirm your chosen service & lock a priority onboarding spot today—100% credited to your final bill.",
    highlights: [
      "Instant Priority Project Slot",
      "Dedicated Project Lead Assigned",
      "100% Credited to Final Invoice",
    ],
  },
};

function getCandidateBases() {
  const bases = [];
  if (API_BASE) {
    bases.push(API_BASE.replace(/\/api\/?$/, "").replace(/\/+$/, ""));
  }
  bases.push("");
  if (
    typeof window !== "undefined" &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1"
  ) {
    bases.push("https://dashboard.devinquire.com/api/public");
  }
  return Array.from(new Set(bases));
}

async function fetchJsonWithFallback(subpath, options = {}) {
  let lastError = null;

  for (const base of getCandidateBases()) {
    const url = base.endsWith("/api/public")
      ? `${base}/payment${subpath}`
      : `${base}/api/payment${subpath}`;
    try {
      const res = await fetch(url, options);
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        return { ok: true, status: res.status, data };
      }
      if (data && data.message) {
        lastError = new Error(data.message);
        lastError.code = data.code;
        lastError.status = res.status;
        if (res.status >= 400 && res.status < 600 && res.status !== 404) {
          throw lastError;
        }
      }
    } catch (err) {
      lastError = err;
      if (err.status && err.status !== 404) {
        throw err;
      }
    }
  }

  throw (
    lastError ||
    new Error("Unable to connect to the payment server. Please try again.")
  );
}

let razorpayScriptPromise = null;

export function loadRazorpayScript() {
  if (typeof window !== "undefined" && window.Razorpay) {
    return Promise.resolve(true);
  }
  if (razorpayScriptPromise) return razorpayScriptPromise;

  razorpayScriptPromise = new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => {
      razorpayScriptPromise = null;
      resolve(false);
    };
    document.body.appendChild(script);
  });

  return razorpayScriptPromise;
}

export async function createRazorpayOrder(payload) {
  const { data } = await fetchJsonWithFallback("/create-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!data?.success) {
    throw new Error(data?.message || "Unable to initialize Razorpay order.");
  }
  return data;
}

export async function verifyRazorpayPayment(payload) {
  const { data } = await fetchJsonWithFallback("/verify-payment", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!data?.success || !data?.data) {
    throw new Error(data?.message || "Unable to verify Razorpay payment.");
  }
  return data.data;
}

export async function verifyRazorpayStatus({
  orderId = "",
  paymentId = "",
  planType = "consultation",
}) {
  const params = new URLSearchParams();
  if (orderId) params.set("order_id", orderId);
  if (paymentId) params.set("payment_id", paymentId);
  if (planType) params.set("plan", planType);

  const { data } = await fetchJsonWithFallback(
    `/verify-payment?${params.toString()}`
  );
  if (!data?.success || !data?.data) {
    throw new Error(data?.message || "Unable to verify payment status.");
  }
  return data.data;
}

export async function getPaymentPlans() {
  const { data } = await fetchJsonWithFallback("/plans");
  return data;
}
