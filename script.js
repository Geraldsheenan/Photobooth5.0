let qty = 1;
const pricePerPrint = 20000;

const totalText = document.getElementById("totalText");
const statusEl = document.getElementById("status");

function formatIDR(n) {
  return "IDR " + n.toLocaleString("id-ID");
}
function updateTotal() {
  totalText.textContent = formatIDR(qty * pricePerPrint);
}

document.getElementById("btn1").onclick = () => { qty = 1; updateTotal(); };
document.getElementById("btn2").onclick = () => { qty = 2; updateTotal(); };

let es = null;
function listenStatus(invoice) {
  if (es) es.close();
  es = new EventSource(`/events?invoice=${encodeURIComponent(invoice)}`);

  es.addEventListener("status", (ev) => {
    const data = JSON.parse(ev.data);
    const st = String(data.status || "").toUpperCase();
    statusEl.textContent = `Status: ${st}`;

    if (st.includes("SUCCESS") || st.includes("PAID") || st.includes("SETTLED")) {
      statusEl.textContent = "✅ Pembayaran berhasil!";
    }
    if (st.includes("FAILED") || st.includes("EXPIRED") || st.includes("CANCEL")) {
      statusEl.textContent = "❌ Pembayaran gagal / expired / dibatalkan.";
    }
  });
}

async function postJSON(url, body) {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { ok: resp.ok, status: resp.status, data };
}

document.getElementById("btnPay").onclick = async () => {
  statusEl.textContent = "Membuat transaksi...";
  const amount = qty * pricePerPrint;

  const { ok, status, data } = await postJSON("/api/doku/create-payment", { amount });

  if (!ok) {
    console.log("CREATE PAYMENT ERROR:", status, data);
    statusEl.textContent = "Gagal: " + (data?.doku?.error?.message || data.message || "Error");
    alert("SERVER ERROR " + status + ":\n" + JSON.stringify(data, null, 2));
    return;
  }

  const { invoiceNumber, paymentUrl } = data;
  listenStatus(invoiceNumber);

  statusEl.textContent = "Membuka Checkout...";
  if (typeof window.loadJokulCheckout === "function") {
    window.loadJokulCheckout(paymentUrl);
  } else {
    window.location.href = paymentUrl;
  }
};

updateTotal();
