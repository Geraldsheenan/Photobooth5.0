import "dotenv/config";
import crypto from "crypto";
import express from "express";

const app = express();
app.use(express.json());
app.use(express.static(process.cwd())); // serve index.html, script.js

// ===================== Realtime status via SSE =====================
const orderStatus = Object.create(null);
const listeners = Object.create(null);

function pushStatus(invoice, status, raw = null) {
  orderStatus[invoice] = {
    status,
    updatedAt: new Date().toISOString(),
    raw,
  };

  const set = listeners[invoice];
  if (set) {
    for (const res of set) {
      res.write(`event: status\n`);
      res.write(`data: ${JSON.stringify(orderStatus[invoice])}\n\n`);
    }
  }
}

app.get("/events", (req, res) => {
  const invoice = String(req.query.invoice || "");
  if (!invoice) return res.status(400).end("Missing invoice");

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  if (!listeners[invoice]) listeners[invoice] = new Set();
  listeners[invoice].add(res);

  const init = orderStatus[invoice] || { status: "CREATED", updatedAt: new Date().toISOString() };
  res.write(`event: status\n`);
  res.write(`data: ${JSON.stringify(init)}\n\n`);

  const hb = setInterval(() => {
    res.write(`event: ping\n`);
    res.write(`data: {}\n\n`);
  }, 25000);

  req.on("close", () => {
    clearInterval(hb);
    listeners[invoice]?.delete(res);
    if (listeners[invoice] && listeners[invoice].size === 0) delete listeners[invoice];
  });
});

// ===================== DOKU helpers =====================
function dokuBaseUrl() {
  return process.env.DOKU_ENV === "production"
    ? "https://api.doku.com"
    : "https://api-sandbox.doku.com";
}

function isoTimestampNoMs() {
  // ISO8601 UTC 'Z', no milliseconds
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sha256Base64(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("base64");
}

function hmacSha256Base64(secret, message) {
  return crypto.createHmac("sha256", secret).update(message, "utf8").digest("base64");
}

/**
 * Signature component (Checkout / non-SNAP):
 * Client-Id, Request-Id, Request-Timestamp, Request-Target, Digest(base64 sha256 body)
 */
function generateSignature({ clientId, requestId, requestTimestamp, requestTarget, digest, secretKey }) {
  const component =
    `Client-Id:${clientId}\n` +
    `Request-Id:${requestId}\n` +
    `Request-Timestamp:${requestTimestamp}\n` +
    `Request-Target:${requestTarget}\n` +
    `Digest:${digest}`;

  return `HMACSHA256=${hmacSha256Base64(secretKey, component)}`;
}

function ensurePathUrl(baseOrFull, path) {
  if (!baseOrFull) return "";
  try {
    const u = new URL(baseOrFull);
    // kalau user hanya isi domain ngrok (tanpa path), append path
    if (u.pathname === "/" || u.pathname === "") u.pathname = path;
    return u.toString().replace(/\/$/, "");
  } catch {
    return baseOrFull;
  }
}

// ===================== Create payment (Checkout) =====================
app.post("/api/doku/create-payment", async (req, res) => {
  try {
    const clientId = String(process.env.DOKU_CLIENT_ID || "").trim();
    const secretKey = String(process.env.DOKU_SECRET_KEY || "").trim();

    if (!clientId || !secretKey) {
      return res.status(500).json({ ok: false, message: "DOKU_CLIENT_ID / DOKU_SECRET_KEY belum diisi" });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, message: "amount harus integer > 0 (tanpa desimal)" });
    }

    const invoiceNumber = `INV${Date.now()}`;
    pushStatus(invoiceNumber, "CREATED");

    // kalau env hanya domain, otomatis jadi /result dan /notifications/doku
    const callbackUrl = ensurePathUrl(process.env.DOKU_CALLBACK_URL || "http://localhost:3000/result", "/result");
    const notifyUrl = ensurePathUrl(
      process.env.DOKU_NOTIFY_URL || "http://localhost:3000/notifications/doku",
      "/notifications/doku"
    );

    // ✅ FINAL PAYLOAD: QRIS ONLY
    const payload = {
      order: {
        amount,
        invoice_number: invoiceNumber,
        currency: "IDR",
        auto_redirect: false,
        callback_url: callbackUrl,
      },
      payment: {
        payment_due_date: 60,
        payment_method_types: ["QRIS"], // ✅ hanya QRIS
      },
      additional_info: {
        doku_wallet_notify_url: notifyUrl,
      },
    };

    const requestTarget = "/checkout/v1/payment";
    const url = `${dokuBaseUrl()}${requestTarget}`;

    const bodyString = JSON.stringify(payload);
    const digest = sha256Base64(bodyString);

    const requestId = crypto.randomUUID();
    const requestTimestamp = isoTimestampNoMs();

    const signature = generateSignature({
      clientId,
      requestId,
      requestTimestamp,
      requestTarget,
      digest,
      secretKey,
    });

    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Client-Id": clientId,
        "Request-Id": requestId,
        "Request-Timestamp": requestTimestamp,
        "Signature": signature,
      },
      body: bodyString,
    });

    const text = await resp.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }

    if (!resp.ok) {
      pushStatus(invoiceNumber, "FAILED_CREATE", data);
      return res.status(resp.status).json({
        ok: false,
        message: "DOKU API error",
        status: resp.status,
        doku: data,
        sent: payload,
        debug: { requestTarget, requestTimestamp, clientId },
      });
    }

    const paymentUrl = data?.response?.payment?.url;
    if (!paymentUrl) {
      pushStatus(invoiceNumber, "FAILED_NO_URL", data);
      return res.status(500).json({ ok: false, message: "payment.url tidak ditemukan", doku: data });
    }

    pushStatus(invoiceNumber, "WAITING_PAYMENT", { paymentUrl });
    return res.json({ ok: true, invoiceNumber, paymentUrl });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e?.message || String(e) });
  }
});

// ===================== Notification (server-to-server) =====================
app.post("/notifications/doku", (req, res) => {
  const body = req.body || {};

  const invoice =
    body?.order?.invoice_number ||
    body?.invoice_number ||
    body?.invoiceNumber ||
    "";

  const status =
    body?.transaction?.status ||
    body?.status ||
    body?.payment?.status ||
    "NOTIFIED";

  if (invoice) pushStatus(String(invoice), String(status).toUpperCase(), body);
  res.json({ ok: true });
});

app.get("/result", (_req, res) => res.send("OK"));

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Running http://localhost:${PORT}`));
