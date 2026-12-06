/**
 * jana-pedidos — backend de pedidos da Jana Abreu Confeitaria.
 * Cloudflare Worker + D1. Sem segredos neste arquivo: ADMIN_PASSWORD_HASH,
 * SESSION_SECRET, INFINITE_HANDLE e GITHUB_TOKEN (editor do site) são secrets do Worker.
 */

const MAX_BODY = 32 * 1024;
const MAX_ITEMS = 60;
const SESSION_HOURS = 12;
const ORDER_STATUSES = [
  "solicitado",
  "aguardando pagamento",
  "pago",
  "confirmado",
  "em_producao",
  "pronto",
  "entregue",
  "cancelado",
];
const PAYMENT_STATUSES = ["pendente", "declarado", "pago", "nao_pago", "a_combinar", "estornado"];
const METHODS = ["infinitepay", "pix", "whatsapp"];

/* ---------------- helpers ---------------- */

function nowIso() {
  return new Date().toISOString();
}

const ANTECEDENCIA_MINIMA_DIAS = 2;

function pad2(value) {
  return ("0" + String(value)).slice(-2);
}

function todayYmd(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now || new Date());
  const map = {};
  parts.forEach((part) => {
    if (part.type !== "literal") map[part.type] = part.value;
  });
  return map.year + "-" + map.month + "-" + map.day;
}

function addDaysYmd(ymd, days) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + Number(days || 0)));
  return date.getUTCFullYear() + "-" + pad2(date.getUTCMonth() + 1) + "-" + pad2(date.getUTCDate());
}

function formatDateLongBR(ymd) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  const weekday = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "UTC" }).format(date);
  return weekday + ", " + match[3] + "/" + match[2];
}

function minDesiredDate(now) {
  return addDaysYmd(todayYmd(now), ANTECEDENCIA_MINIMA_DIAS);
}

function pausaInRange(ymd, inicio, fim) {
  const start = inicio || "";
  const end = fim || "";
  if (!ymd) return false;
  if (start && end) return ymd >= start && ymd <= end;
  if (start && !end) return ymd >= start;
  if (!start && end) return ymd <= end;
  return !!ymd;
}

function weekdayUtc(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)).getUTCDay();
}

function desiredDateUnavailability(ymd, pausa) {
  const cfg = pausa || {};
  const blocked = Array.isArray(cfg.datasBloqueadas)
    ? cfg.datasBloqueadas.find((item) => item && (item.data || item.date) === ymd)
    : null;
  if (blocked) return { kind: "bloqueada", motivo: String(blocked.motivo || "").trim() };
  // pausa ligada sem datas = todos os dias fechados; até/entre datas = só esses dias. Vale só para a data pedida.
  if (cfg.ativo && pausaInRange(ymd, cfg.inicio, cfg.fim)) {
    return { kind: "pausa", motivo: String(cfg.mensagem || "").trim() };
  }
  const periodos = Array.isArray(cfg.periodos) ? cfg.periodos : [];
  for (const periodo of periodos) {
    if (periodo && (periodo.inicio || periodo.fim) && pausaInRange(ymd, periodo.inicio, periodo.fim)) {
      return { kind: "pausa", motivo: String(periodo.mensagem || cfg.mensagem || "").trim() };
    }
  }
  if (cfg.fimDeSemana) {
    const wd = weekdayUtc(ymd);
    if (wd === 0) return { kind: "fimDeSemana", motivo: String(cfg.mensagem || "").trim() };
  }
  return null;
}

function firstAvailableDesiredDate(pausa, now) {
  let ymd = minDesiredDate(now);
  for (let i = 0; i < 550; i++) {
    if (!desiredDateUnavailability(ymd, pausa)) return ymd;
    ymd = addDaysYmd(ymd, 1);
  }
  return minDesiredDate(now);
}

function unavailableDateMessage(info, minYmd) {
  const next = minYmd
    ? " A próxima data livre é " + formatDateLongBR(minYmd) + "."
    : " No momento não há datas disponíveis; combine a data com a Jana pelo WhatsApp.";
  const motivo = info && info.motivo ? info.motivo : "";
  if (info && info.kind === "bloqueada") {
    return motivo ? "Esta data não está disponível (" + motivo + ")." + next : "Esta data não está disponível." + next;
  }
  return motivo ? "Esta data não está disponível (" + motivo + ")." + next : "Essa data não está disponível." + next;
}

let pausaCache = null;

async function loadPausa(env) {
  if (pausaCache && Date.now() - pausaCache.at < 5 * 60 * 1000) return pausaCache.data;
  const bases = String(env.SITE_DATA_URL || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const base of bases) {
    try {
      const root = base.endsWith("/") ? base : base + "/";
      const res = await fetch(root + "data/pausa.json", { cf: { cacheTtl: 120 } });
      if (!res.ok) continue;
      const data = await res.json();
      if (!data || typeof data !== "object") continue;
      pausaCache = { at: Date.now(), data };
      return data;
    } catch (e) {}
  }
  return null;
}

async function assertCustomerDesiredDate(desired, env, now) {
  if (!desired) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desired)) throw new HttpError(400, "data inválida");
  const minLead = minDesiredDate(now);
  if (desired < minLead) {
    throw new HttpError(
      400,
      "Precisamos de pelo menos 2 dias para preparar sua encomenda. Escolha a partir de " + formatDateLongBR(minLead) + "."
    );
  }
  const pausa = env ? await loadPausa(env) : null;
  const first = firstAvailableDesiredDate(pausa, now);
  const min = desiredDateUnavailability(first, pausa) ? "" : first;
  const unavail = desiredDateUnavailability(desired, pausa);
  if (unavail) throw new HttpError(400, unavailableDateMessage(unavail, min));
}


function str(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, max);
}

function digits(value, max) {
  return String(value == null ? "" : value).replace(/\D/g, "").slice(0, max || 20);
}

function toCents(reais) {
  const n = Number(reais);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

function fromCents(cents) {
  return cents == null ? null : Math.round(Number(cents)) / 100;
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function originAllowed(env, origin) {
  if (!origin) return false;
  const list = allowedOrigins(env);
  if (list.includes(origin)) return true;
  if (env.ALLOW_LOCALHOST === "1" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function corsHeaders(env, request) {
  const origin = request.headers.get("Origin") || "";
  const h = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key, X-Order-Token, X-Item-Key, X-File-Name",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
  if (originAllowed(env, origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function json(env, request, data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign(
      {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
      corsHeaders(env, request)
    ),
  });
}

async function readJson(request, max) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > max) throw new HttpError(413, "corpo grande demais");
  const text = await request.text();
  if (text.length > max) throw new HttpError(413, "corpo grande demais");
  if (!text) return {};
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("x");
    return data;
  } catch (e) {
    throw new HttpError(400, "JSON inválido");
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function randomToken(bytes) {
  const buf = new Uint8Array(bytes || 24);
  crypto.getRandomValues(buf);
  return b64url(buf);
}

function b64url(buf) {
  let s = "";
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return b64url(d);
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

function safeEqual(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

function generateNsu() {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(new Date())
    .replace(/-/g, "");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  let tail = "";
  for (const b of buf) tail += alphabet[b % alphabet.length];
  return "JA-" + ymd + "-" + tail;
}

const NSU_RE = /^JA-\d{8}-[A-Z0-9]{4,10}$/;

/* ---------------- número do pedido (curto e sequencial) ----------------
   O número que a cliente e a Jana veem é orders.order_number: 1001, 1002, … 2000, 10000…
   Ele sai de um contador no D1 (order_counter), incrementado na MESMA transação (batch) do
   INSERT, então dois pedidos simultâneos nunca recebem o mesmo número (e há índice UNIQUE).
   Números de pedidos excluídos não são reaproveitados.
   O NSU (JA-AAAAMMDD-XXXXXX) continua existindo só para a InfinitePay (order_nsu), para o
   webhook e para as URLs de status; não é mostrado como número do pedido.
   A migração é idempotente e roda sozinha na primeira requisição de cada instância
   (ver migrations/0003_order_number.sql para rodar à mão, se preferir). */
const ORDER_NUMBER_BASE = 1000; // o primeiro pedido recebe 1001
const NEXT_NUMBER_SQL = "(SELECT value FROM order_counter WHERE name = 'orders')";
let orderNumbering = null; // Promise<boolean> por instância

function bumpCounterStmt(env, guardSeq) {
  if (guardSeq == null) {
    return env.DB.prepare("UPDATE order_counter SET value = value + 1 WHERE name = 'orders'");
  }
  return env.DB.prepare(
    "UPDATE order_counter SET value = value + 1 WHERE name = 'orders' AND EXISTS (SELECT 1 FROM orders WHERE seq = ? AND order_number IS NULL)"
  ).bind(guardSeq);
}

/* Pedidos sem número (antigos, ou gravados por um Worker antigo num rollback) recebem número
   em ordem de criação, em transações curtas. */
async function backfillOrderNumbers(env) {
  const { results } = await env.DB.prepare(
    "SELECT seq FROM orders WHERE order_number IS NULL ORDER BY created_at, seq"
  ).all();
  const rows = results || [];
  for (let i = 0; i < rows.length; i += 40) {
    const stmts = [];
    for (const r of rows.slice(i, i + 40)) {
      stmts.push(bumpCounterStmt(env, r.seq));
      stmts.push(
        env.DB.prepare("UPDATE orders SET order_number = " + NEXT_NUMBER_SQL + " WHERE seq = ? AND order_number IS NULL").bind(r.seq)
      );
    }
    await env.DB.batch(stmts);
  }
}

async function migrateOrderNumbers(env) {
  const info = await env.DB.prepare("PRAGMA table_info(orders)").all();
  const cols = (info.results || []).map((c) => c.name);
  if (!cols.includes("order_number")) {
    try {
      await env.DB.prepare("ALTER TABLE orders ADD COLUMN order_number INTEGER").run();
    } catch (err) {
      // outra instância pode ter criado a coluna ao mesmo tempo
      if (!/duplicate column/i.test(String((err && err.message) || err))) throw err;
    }
  }
  await env.DB.batch([
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS orders_order_number ON orders(order_number)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS order_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL)"),
    env.DB.prepare(
      "INSERT OR IGNORE INTO order_counter (name, value) SELECT 'orders', MAX(?, COALESCE(MAX(order_number), 0)) FROM orders"
    ).bind(ORDER_NUMBER_BASE),
  ]);
  // Pedidos antigos (sem número) recebem número em ordem de criação.
  await backfillOrderNumbers(env);
  return true;
}

/* Nunca lança: se a migração falhar, o Worker segue criando pedidos (sem número) como antes. */
async function ensureOrderNumbers(env) {
  if (!orderNumbering) {
    orderNumbering = migrateOrderNumbers(env).catch((err) => {
      console.error("numeração de pedidos indisponível", err && err.message ? err.message : String(err));
      orderNumbering = null; // tenta de novo na próxima requisição
      return false;
    });
  }
  return orderNumbering;
}

/* Executa o INSERT do pedido já com o próximo número, numa transação só. */
async function insertOrderNumbered(env, numbered, sqlCols, sqlValues, binds) {
  if (!numbered) {
    await env.DB.prepare("INSERT INTO orders (" + sqlCols + ") VALUES (" + sqlValues + ")").bind(...binds).run();
    return;
  }
  await env.DB.batch([
    bumpCounterStmt(env),
    env.DB.prepare(
      "INSERT INTO orders (" + sqlCols + ", order_number) VALUES (" + sqlValues + ", " + NEXT_NUMBER_SQL + ")"
    ).bind(...binds),
  ]);
}

function orderNumberOf(row) {
  return row && row.order_number != null && row.order_number !== "" ? String(row.order_number) : "";
}

/* ---------------- catálogo (preços oficiais do site) ---------------- */

let catalogCache = null;

async function loadCatalog(env) {
  if (catalogCache && Date.now() - catalogCache.at < 5 * 60 * 1000) return catalogCache;
  const bases = String(env.SITE_DATA_URL || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const base of bases) {
    try {
      const root = base.endsWith("/") ? base : base + "/";
      const [pr, sr] = await Promise.all([
        fetch(root + "data/products.json", { cf: { cacheTtl: 120 } }),
        fetch(root + "data/site.json", { cf: { cacheTtl: 120 } }),
      ]);
      if (!pr.ok || !sr.ok) continue;
      const products = await pr.json();
      const site = await sr.json();
      if (!Array.isArray(products)) continue;
      const map = new Map();
      for (const p of products) {
        if (p && p.id) map.set(String(p.id), p);
      }
      catalogCache = { at: Date.now(), products: map, site: site || {} };
      return catalogCache;
    } catch (e) {
      /* tenta a próxima base */
    }
  }
  return null;
}

function resolveTaxa(site, modalidade, regiao) {
  if (modalidade !== "entrega") return { taxa: 0, pendente: false };
  const raw = (site && site.entrega) || {};
  const table = raw.porRegiao && typeof raw.porRegiao === "object" ? raw.porRegiao : {};
  const ids = Object.keys(table);
  if (ids.length) {
    const v = table[regiao];
    if (v == null) return { taxa: 0, pendente: true };
    const t = Number(typeof v === "object" ? (v.taxa != null ? v.taxa : v.valor) : v);
    return Number.isFinite(t) ? { taxa: t, pendente: false } : { taxa: 0, pendente: true };
  }
  const t = raw.taxa == null || raw.taxa === "" ? null : Number(raw.taxa);
  return Number.isFinite(t) ? { taxa: t, pendente: false } : { taxa: 0, pendente: true };
}

function productMinQty(product) {
  const n = product && product.minQty;
  if (typeof n !== "number" || !Number.isFinite(n)) return 1;
  const qty = Math.floor(n);
  return qty >= 2 && qty <= 1000 ? qty : 1;
}

function fixedPrice(product) {
  if (!product || product.active === false) return null;
  const price = product.price;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return null;
  const label = String(product.priceLabel || product.precoLabel || "");
  if (/\ba combinar\b|\bsob consulta\b/i.test(label)) return null;
  return price;
}

/* ---------------- validação do pedido ---------------- */

function cleanItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  if (rawItems.length > MAX_ITEMS) throw new HttpError(400, "itens demais");
  return rawItems.map((it) => {
    const quantity = Math.floor(Number(it && it.quantity));
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > 1000) {
      throw new HttpError(400, "quantidade inválida");
    }
    const price = Number(it && it.price);
    return {
      id: str(it && it.id, 120),
      name: str(it && it.name, 160) || "Item",
      flavor: str(it && it.flavor, 120),
      quantity,
      price: Number.isFinite(price) && price >= 0 ? Math.round(price * 100) / 100 : 0,
    };
  });
}

async function priceOrder(env, items, modalidade, regiao, requireFixed) {
  const catalog = await loadCatalog(env);
  const notes = [];
  let verified = !!catalog;
  const priced = items.map((it) => {
    if (!catalog) return Object.assign({}, it);
    const product = catalog.products.get(it.id);
    const minQty = productMinQty(product);
    if (product && minQty >= 2 && it.quantity < minQty) {
      throw new HttpError(
        422,
        "«" + (str(product.name, 160) || it.name || "Produto") + "»: pedido mínimo de " + minQty + " unidades."
      );
    }
    const official = fixedPrice(product);
    if (official == null) {
      verified = false;
      notes.push("sem preço fixo: " + (it.id || it.name));
      return Object.assign({}, it);
    }
    if (Math.abs(official - it.price) > 0.004) {
      notes.push("preço corrigido: " + it.id + " " + it.price + "→" + official);
    }
    return Object.assign({}, it, { price: official, name: str(product.name, 160) || it.name });
  });
  if (requireFixed && (!catalog || !verified)) {
    throw new HttpError(
      catalog ? 422 : 503,
      catalog ? "item sem preço fixo para pagamento online" : "catálogo indisponível"
    );
  }
  const taxa = resolveTaxa(catalog ? catalog.site : {}, modalidade, regiao);
  if (requireFixed && taxa.pendente) throw new HttpError(422, "taxa de entrega a confirmar");
  const subtotalCents = priced.reduce((s, it) => s + Math.round(it.price * 100) * it.quantity, 0);
  const taxaCents = taxa.pendente ? null : Math.round(taxa.taxa * 100);
  return {
    items: priced,
    subtotalCents,
    taxaCents,
    taxaPendente: taxa.pendente,
    totalCents: subtotalCents + (taxaCents || 0),
    verified,
    notes,
  };
}

/* ---------------- InfinitePay ---------------- */

function ipBase(env) {
  return String(env.INFINITEPAY_API || "https://api.checkout.infinitepay.io").replace(/\/+$/, "");
}

function handleOf(env) {
  return String(env.INFINITE_HANDLE || "").replace(/\$/g, "").trim();
}

async function paymentCheck(env, orderNsu, transactionNsu, slug) {
  const handle = handleOf(env);
  if (!handle) throw new HttpError(503, "handle não configurado");
  const res = await fetch(ipBase(env) + "/payment_check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      handle,
      order_nsu: orderNsu,
      transaction_nsu: transactionNsu,
      slug,
    }),
  });
  if (!res.ok) throw new HttpError(502, "payment_check " + res.status);
  const data = await res.json().catch(() => ({}));
  return data || {};
}

function checkoutUrlOf(data) {
  if (!data) return "";
  const nested = data.data || data.result || {};
  return data.checkout_url || data.link || data.url || nested.checkout_url || nested.link || nested.url || "";
}

async function createLink(env, order, items, redirectUrl, customer) {
  const handle = handleOf(env);
  if (!handle) return { ok: false, reason: "handle" };
  const ipItems = items.map((it) => ({
    quantity: it.quantity,
    price: Math.round(it.price * 100),
    description: (it.name + (it.flavor ? " (" + it.flavor + ")" : "")).slice(0, 120),
  }));
  if (order.taxaCents && order.taxaCents > 0) {
    ipItems.push({ quantity: 1, price: order.taxaCents, description: "Taxa de entrega" });
  }
  const body = {
    handle,
    order_nsu: order.nsu,
    redirect_url: redirectUrl,
    webhook_url: webhookUrl(env),
    items: ipItems,
  };
  if (customer) body.customer = customer;
  const post = (payload) =>
    fetch(ipBase(env) + "/links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  try {
    let res = await post(body);
    if (res.status === 422 && body.customer) {
      // a API recusa alguns formatos de cliente; tenta de novo sem o bloco customer
      delete body.customer;
      res = await post(body);
    }
    if (!res.ok) return { ok: false, reason: "http " + res.status };
    const url = checkoutUrlOf(await res.json().catch(() => null));
    if (!/^https:\/\//i.test(url)) return { ok: false, reason: "sem url" };
    return { ok: true, url };
  } catch (e) {
    return { ok: false, reason: "rede" };
  }
}

/* Mesmas regras do site (js/pagamento.js → infinitePayCustomer): a API responde 422 a dados fora do formato. */
function ipCustomer(nome, telefoneRaw, email) {
  const customer = {};
  const name = String(nome || "").trim();
  if (name.length >= 3) customer.name = name;
  const raw = String(telefoneRaw || "");
  const d = raw.replace(/\D/g, "");
  let national = d;
  if (d.indexOf("55") === 0 && (d.length === 12 || d.length === 13 || /^\s*(\+\s*|00\s*)55/.test(raw))) national = d.slice(2);
  if (national.length === 10 || national.length === 11) customer.phone_number = "+55" + national;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim())) customer.email = String(email).trim();
  return Object.keys(customer).length ? customer : null;
}

function webhookUrl(env) {
  return String(env.PUBLIC_URL || "").replace(/\/+$/, "") + "/webhook/infinitepay";
}

function validRedirect(env, url) {
  try {
    const u = new URL(url);
    const origin = u.origin;
    if (!originAllowed(env, origin)) return false;
    return /\/pagamento\/?$/.test(u.pathname) && !u.search && !u.hash;
  } catch (e) {
    return false;
  }
}

/* ---------------- persistência ---------------- */

function rowToOrder(row) {
  if (!row) return null;
  let items = [];
  let history = [];
  try {
    items = JSON.parse(row.items_json || "[]");
  } catch (e) {
    items = [];
  }
  try {
    history = JSON.parse(row.history_json || "[]");
  } catch (e) {
    history = [];
  }
  const taxa = fromCents(row.taxa_cents);
  return {
    id: row.nsu,
    number: orderNumberOf(row),
    orderNsu: row.nsu,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status,
    paymentStatus: row.payment_status,
    paymentMethod: row.method,
    captureMethod: row.capture_method,
    clientId: row.client_id || "",
    clientName: row.client_name,
    clientPhone: row.client_phone,
    clientEmail: row.client_email,
    modalidade: row.modalidade,
    regiao: row.regiao,
    address: row.address,
    desiredDate: row.desired_date,
    notes: row.notes,
    adminNotes: row.admin_notes,
    items,
    subtotal: fromCents(row.subtotal_cents),
    taxa: row.taxa_pendente ? null : taxa,
    taxaPendente: !!row.taxa_pendente,
    frete: taxa || 0,
    total: fromCents(row.total_cents),
    clientTotal: fromCents(row.client_total_cents),
    priceVerified: !!row.price_verified,
    priceNote: row.price_note,
    transactionNsu: row.transaction_nsu || "",
    checkoutSlug: row.invoice_slug,
    receiptUrl: row.receipt_url,
    paidAmount: fromCents(row.paid_amount_cents),
    amountMismatch: !!row.amount_mismatch,
    paidAt: row.paid_at || "",
    paidVia: row.paid_via,
    source: "worker",
    history,
  };
}

async function getOrderRow(env, nsu) {
  return env.DB.prepare("SELECT * FROM orders WHERE nsu = ?").bind(nsu).first();
}

function pushHistory(row, entry) {
  let list = [];
  try {
    list = JSON.parse(row.history_json || "[]");
  } catch (e) {
    list = [];
  }
  list.push(Object.assign({ at: nowIso() }, entry));
  return JSON.stringify(list.slice(-60));
}

async function upsertClient(env, nome, telefone, email) {
  const phone = digits(telefone, 15);
  const mail = str(email, 160).toLowerCase();
  if (!phone && !mail) return null;
  let existing = null;
  if (phone) {
    existing = await env.DB.prepare("SELECT * FROM clients WHERE telefone = ? LIMIT 1").bind(phone).first();
  }
  if (!existing && mail) {
    existing = await env.DB.prepare("SELECT * FROM clients WHERE email = ? LIMIT 1").bind(mail).first();
  }
  const t = nowIso();
  if (existing) {
    await env.DB.prepare(
      "UPDATE clients SET nome = ?, telefone = ?, email = ?, updated_at = ? WHERE id = ?"
    )
      .bind(nome || existing.nome, phone || existing.telefone, mail || existing.email, t, existing.id)
      .run();
    return existing.id;
  }
  const id = "cli-" + randomToken(9);
  await env.DB.prepare(
    "INSERT INTO clients (id, nome, telefone, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  )
    .bind(id, nome, phone, mail, t, t)
    .run();
  return id;
}

/* Marca como pago SOMENTE após payment_check confirmar. Idempotente. */
async function confirmPayment(env, nsu, transactionNsu, slug, receiptUrl, via) {
  const row = await getOrderRow(env, nsu);
  if (!row) return { ok: false, code: "pedido_desconhecido" };
  if (row.method !== "infinitepay") return { ok: false, code: "metodo_diferente" };
  if (row.payment_status === "pago" && row.transaction_nsu) {
    return {
      ok: true,
      already: true,
      paid: true,
      sameTransaction: row.transaction_nsu === transactionNsu,
      row,
    };
  }
  const check = await paymentCheck(env, nsu, transactionNsu, slug);
  const paid = !!(check && check.success !== false && check.paid === true);
  if (!paid) return { ok: true, paid: false, row, check };
  const amount = Number(check.amount);
  const paidAmount = Number(check.paid_amount != null ? check.paid_amount : check.amount);
  const mismatch = Number.isFinite(amount) && amount !== row.total_cents ? 1 : 0;
  const receipt = /^https:\/\//i.test(String(receiptUrl || "")) ? str(receiptUrl, 500) : row.receipt_url;
  const t = nowIso();
  const res = await env.DB.prepare(
    `UPDATE orders SET payment_status = 'pago',
       status = CASE WHEN status IN ('solicitado','aguardando pagamento') THEN 'pago' ELSE status END,
       capture_method = ?, transaction_nsu = ?, invoice_slug = ?, receipt_url = ?,
       paid_amount_cents = ?, amount_mismatch = ?, paid_at = ?, paid_via = ?, updated_at = ?, history_json = ?
     WHERE nsu = ? AND payment_status != 'pago'`
  )
    .bind(
      str(check.capture_method, 30),
      str(transactionNsu, 80),
      str(slug, 80),
      receipt || "",
      Number.isFinite(paidAmount) ? Math.round(paidAmount) : null,
      mismatch,
      t,
      via,
      t,
      pushHistory(row, { event: "pago", via, amount: Number.isFinite(amount) ? amount : null }),
      nsu
    )
    .run();
  const updated = await getOrderRow(env, nsu);
  return { ok: true, paid: true, already: !res.meta || res.meta.changes === 0, row: updated, check };
}

/* ---------------- rotas públicas ---------------- */

async function createOrder(env, request) {
  const body = await readJson(request, MAX_BODY);
  const method = METHODS.includes(body.method) ? body.method : null;
  if (!method) throw new HttpError(400, "método inválido");
  const nome = str(body.nome, 120);
  const telefone = digits(body.telefone, 15);
  if (!nome) throw new HttpError(400, "nome obrigatório");
  if (telefone.length < 10) throw new HttpError(400, "telefone inválido");
  const email = str(body.email, 160);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "e-mail inválido");
  const modalidade = body.modalidade === "entrega" ? "entrega" : "retirada";
  const address = modalidade === "entrega" ? str(body.endereco, 300) : "";
  if (modalidade === "entrega" && !address) throw new HttpError(400, "endereço obrigatório");
  const regiao = str(body.regiao, 60);
  const desired = str(body.data, 10);
  if (desired && !/^\d{4}-\d{2}-\d{2}$/.test(desired)) throw new HttpError(400, "data inválida");
  await assertCustomerDesiredDate(desired, env);
  const notes = str(body.observacoes, 1500);
  const items = cleanItems(body.items);
  if (!items.length && !notes) throw new HttpError(400, "pedido vazio");
  if (method !== "whatsapp" && !items.length) throw new HttpError(400, "pedido sem itens");

  const idem = str(request.headers.get("Idempotency-Key"), 80);
  if (idem) {
    const prev = await env.DB.prepare("SELECT * FROM orders WHERE idem_key = ?").bind(idem).first();
    if (prev) {
      return json(
        env,
        request,
        { ok: true, duplicate: true, nsu: prev.nsu, number: orderNumberOf(prev), checkoutUrl: prev.checkout_url || "" },
        200
      );
    }
  }

  const pricing = await priceOrder(env, items, modalidade, regiao, method === "infinitepay");
  const clientTotal = toCents(body.total);
  const priceNotes = pricing.notes.slice();
  if (clientTotal != null && clientTotal !== pricing.totalCents) {
    priceNotes.push("total do navegador " + clientTotal + " ≠ calculado " + pricing.totalCents);
  }

  let redirectUrl = "";
  if (method === "infinitepay") {
    redirectUrl = str(body.redirect_url, 300);
    if (!validRedirect(env, redirectUrl)) throw new HttpError(400, "redirect_url inválida");
    if (pricing.totalCents < 100) throw new HttpError(422, "total mínimo R$ 1,00");
  }

  const nsu = generateNsu();
  const token = randomToken(18);
  const tokenHash = await sha256(token);
  const t = nowIso();
  const clientId = await upsertClient(env, nome, telefone, email);
  const status = method === "whatsapp" ? "solicitado" : "aguardando pagamento";
  const paymentStatus =
    method === "pix" ? (body.declared === true ? "declarado" : "pendente") : method === "whatsapp" ? "a_combinar" : "pendente";
  const numbered = await ensureOrderNumbers(env);
  await insertOrderNumbered(
    env,
    numbered,
    `nsu, token_hash, idem_key, created_at, updated_at, method, status, payment_status, client_id,
      client_name, client_phone, client_email, modalidade, regiao, address, desired_date, notes, items_json,
      subtotal_cents, taxa_cents, taxa_pendente, total_cents, client_total_cents, price_verified, price_note, history_json`,
    "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?",
    [
      nsu,
      tokenHash,
      idem || null,
      t,
      t,
      method,
      status,
      paymentStatus,
      clientId,
      nome,
      telefone,
      email,
      modalidade,
      regiao,
      address,
      desired,
      notes,
      JSON.stringify(pricing.items),
      pricing.subtotalCents,
      pricing.taxaCents,
      pricing.taxaPendente ? 1 : 0,
      pricing.totalCents,
      clientTotal,
      pricing.verified ? 1 : 0,
      priceNotes.join("; ").slice(0, 900),
      JSON.stringify([{ at: t, event: "criado", method, paymentStatus }]),
    ]
  );
  const number = numbered ? orderNumberOf(await getOrderRow(env, nsu)) : "";

  let checkoutUrl = "";
  let linkError = "";
  if (method === "infinitepay" && body.createLink !== false) {
    const link = await createLink(
      env,
      { nsu, taxaCents: pricing.taxaCents },
      pricing.items,
      redirectUrl,
      ipCustomer(nome, body.telefone, email)
    );
    if (link.ok) {
      checkoutUrl = link.url;
      await env.DB.prepare("UPDATE orders SET checkout_url = ? WHERE nsu = ?").bind(checkoutUrl, nsu).run();
    } else {
      linkError = link.reason;
    }
  }

  return json(
    env,
    request,
    {
      ok: true,
      nsu,
      token,
      number,
      status,
      paymentStatus,
      totals: {
        subtotal: fromCents(pricing.subtotalCents),
        taxa: fromCents(pricing.taxaCents),
        taxaPendente: pricing.taxaPendente,
        total: fromCents(pricing.totalCents),
      },
      items: pricing.items,
      priceVerified: pricing.verified,
      checkoutUrl,
      linkError,
      webhookUrl: method === "infinitepay" ? webhookUrl(env) : undefined,
    },
    201
  );
}

async function declarePix(env, request, nsu) {
  const body = await readJson(request, 2048);
  const row = await getOrderRow(env, nsu);
  if (!row || !safeEqual(row.token_hash, await sha256(str(body.token, 100)))) {
    throw new HttpError(404, "pedido não encontrado");
  }
  if (row.method !== "pix") throw new HttpError(409, "não é Pix");
  if (row.payment_status === "pendente") {
    await env.DB.prepare("UPDATE orders SET payment_status = 'declarado', updated_at = ?, history_json = ? WHERE nsu = ?")
      .bind(nowIso(), pushHistory(row, { event: "cliente declarou Pix pago" }), nsu)
      .run();
  }
  return json(env, request, { ok: true, nsu, number: orderNumberOf(row), paymentStatus: "declarado" });
}

async function orderStatus(env, request, nsu, url) {
  if (!NSU_RE.test(nsu)) throw new HttpError(404, "pedido não encontrado");
  await ensureOrderNumbers(env);
  let row = await getOrderRow(env, nsu);
  if (!row) throw new HttpError(404, "pedido não encontrado");
  const txn = str(url.searchParams.get("transaction_nsu"), 80);
  const slug = str(url.searchParams.get("slug"), 80);
  const receipt = str(url.searchParams.get("receipt_url"), 500);
  let checked = false;
  let checkError = "";
  if (row.method === "infinitepay" && row.payment_status !== "pago" && txn && slug) {
    try {
      const r = await confirmPayment(env, nsu, txn, slug, receipt, "retorno");
      checked = true;
      if (r.row) row = r.row;
    } catch (e) {
      checkError = "verificação indisponível";
    }
  }
  const token = str(url.searchParams.get("t"), 100);
  const withDetails = token && safeEqual(row.token_hash, await sha256(token));
  const out = {
    ok: true,
    nsu,
    number: orderNumberOf(row),
    paid: row.payment_status === "pago",
    paymentStatus: row.payment_status,
    status: row.status,
    method: row.method,
    captureMethod: row.capture_method,
    paidAmount: fromCents(row.paid_amount_cents),
    total: fromCents(row.total_cents),
    checked,
    checkError,
  };
  if (withDetails) out.order = rowToOrder(row);
  return json(env, request, out);
}

async function webhook(env, request, ctx) {
  let body = {};
  let raw = "";
  try {
    raw = await request.text();
    if (raw.length > 16 * 1024) return json(env, request, { ok: false, error: "grande demais" }, 413);
    body = JSON.parse(raw || "{}");
  } catch (e) {
    return json(env, request, { ok: false, error: "JSON inválido" }, 400);
  }
  const nsu = str(body.order_nsu, 40);
  const txn = str(body.transaction_nsu, 80);
  const slug = str(body.invoice_slug || body.slug, 80);
  const receipt = str(body.receipt_url, 500);
  const log = async (verified, result) => {
    await env.DB.prepare(
      "INSERT INTO webhook_events (received_at, order_nsu, transaction_nsu, slug, verified, result, body) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(nowIso(), nsu, txn, slug, verified ? 1 : 0, result, raw.slice(0, 4000))
      .run();
  };
  if (!NSU_RE.test(nsu) || !txn || !slug) {
    await log(false, "campos ausentes");
    return json(env, request, { ok: false, error: "campos ausentes" }, 400);
  }
  let r;
  try {
    r = await confirmPayment(env, nsu, txn, slug, receipt, "webhook");
  } catch (e) {
    await log(false, "payment_check falhou");
    return json(env, request, { ok: false, error: "verificação indisponível" }, 400);
  }
  if (!r.ok) {
    await log(false, r.code);
    // pedido inexistente: 200 para não gerar reenvios infinitos
    return json(env, request, { ok: false, ignored: r.code }, 200);
  }
  if (!r.paid) {
    await log(false, "payment_check: não pago");
    return json(env, request, { ok: false, error: "pagamento não confirmado" }, 400);
  }
  await log(true, r.already ? "já estava pago" : "marcado pago");
  return json(env, request, { ok: true, paid: true, already: !!r.already });
}

/* ---------------- admin ---------------- */

/* Senha do painel: ADMIN_PASSWORD_HASH = "pbkdf2$<iterações>$<sal b64>$<hash b64>" (preferido)
   ou, só como legado, ADMIN_PASSWORD em texto. */
function adminConfigured(env) {
  return !!((env.ADMIN_PASSWORD_HASH || env.ADMIN_PASSWORD) && env.SESSION_SECRET);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function passwordMatches(env, pass) {
  const stored = String(env.ADMIN_PASSWORD_HASH || "");
  if (stored) {
    const parts = stored.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
    const iterations = Math.min(100000, Math.max(1000, Number(parts[1]) || 0));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: b64ToBytes(parts[2]), iterations },
      key,
      256
    );
    const got = btoa(String.fromCharCode(...new Uint8Array(bits)));
    return safeEqual(got, parts[3]);
  }
  if (!env.ADMIN_PASSWORD) return false;
  return safeEqual(await sha256(pass), await sha256(env.ADMIN_PASSWORD));
}

async function sessionKey(env) {
  return env.SESSION_SECRET + "|" + (env.ADMIN_PASSWORD_HASH || (await sha256(env.ADMIN_PASSWORD || "")));
}

async function adminLogin(env, request) {
  if (!adminConfigured(env)) throw new HttpError(503, "admin não configurado");
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const nowS = Math.floor(Date.now() / 1000);
  const fail = await env.DB.prepare("SELECT * FROM login_failures WHERE ip = ?").bind(ip).first();
  if (fail && nowS - fail.window_start < 900 && fail.count >= 10) {
    throw new HttpError(429, "muitas tentativas; espere 15 minutos");
  }
  const body = await readJson(request, 1024);
  const pass = String(body.password || "");
  if (!(await passwordMatches(env, pass))) {
    if (!fail || nowS - fail.window_start >= 900) {
      await env.DB.prepare("INSERT OR REPLACE INTO login_failures (ip, count, window_start) VALUES (?, 1, ?)")
        .bind(ip, nowS)
        .run();
    } else {
      await env.DB.prepare("UPDATE login_failures SET count = count + 1 WHERE ip = ?").bind(ip).run();
    }
    await new Promise((r) => setTimeout(r, 400));
    throw new HttpError(401, "senha incorreta");
  }
  if (fail) await env.DB.prepare("DELETE FROM login_failures WHERE ip = ?").bind(ip).run();
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const payload = "adm." + exp + "." + randomToken(8);
  const sig = await hmac(await sessionKey(env), payload);
  return json(env, request, { ok: true, token: payload + "." + sig, expiresAt: new Date(exp).toISOString() });
}

async function requireAdmin(env, request) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(adm\.(\d+)\.[A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!m || !adminConfigured(env)) throw new HttpError(401, "login necessário");
  if (Number(m[2]) < Date.now()) throw new HttpError(401, "sessão expirada");
  const expected = await hmac(await sessionKey(env), m[1]);
  if (!safeEqual(expected, m[3])) throw new HttpError(401, "login necessário");
}

async function adminListOrders(env, request, url) {
  if ((await ensureOrderNumbers(env)) === true) {
    try {
      await backfillOrderNumbers(env);
    } catch (err) {
      console.error("numeração: backfill falhou", err && err.message ? err.message : String(err));
    }
  }
  const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 500));
  const { results } = await env.DB.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT ?").bind(limit).all();
  const orders = results.map(rowToOrder);
  await attachImagesToOrders(env, orders);
  return json(env, request, { ok: true, orders });
}

async function adminPatchOrder(env, request, nsu) {
  const row = await getOrderRow(env, nsu);
  if (!row) throw new HttpError(404, "pedido não encontrado");
  const body = await readJson(request, MAX_BODY);
  const sets = [];
  const vals = [];
  const changed = [];
  const setField = (col, value, label) => {
    sets.push(col + " = ?");
    vals.push(value);
    changed.push(label);
  };
  if (body.status != null) {
    if (!ORDER_STATUSES.includes(body.status)) throw new HttpError(400, "status inválido");
    setField("status", body.status, "status=" + body.status);
  }
  if (body.paymentStatus != null) {
    if (!PAYMENT_STATUSES.includes(body.paymentStatus)) throw new HttpError(400, "status de pagamento inválido");
    setField("payment_status", body.paymentStatus, "pagamento=" + body.paymentStatus);
  }
  const textFields = {
    clientName: ["client_name", 120],
    clientEmail: ["client_email", 160],
    address: ["address", 300],
    notes: ["notes", 1500],
    adminNotes: ["admin_notes", 1500],
    regiao: ["regiao", 60],
  };
  for (const key of Object.keys(textFields)) {
    if (body[key] != null) setField(textFields[key][0], str(body[key], textFields[key][1]), key);
  }
  if (body.clientPhone != null) setField("client_phone", digits(body.clientPhone, 15), "clientPhone");
  if (body.desiredDate != null) {
    const d = str(body.desiredDate, 10);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HttpError(400, "data inválida");
    setField("desired_date", d, "desiredDate");
  }
  if (body.modalidade != null) {
    setField("modalidade", body.modalidade === "entrega" ? "entrega" : "retirada", "modalidade");
  }
  let subtotal = row.subtotal_cents;
  let taxa = row.taxa_cents;
  if (body.items != null) {
    const items = cleanItems(body.items);
    subtotal = items.reduce((s, it) => s + Math.round(it.price * 100) * it.quantity, 0);
    setField("items_json", JSON.stringify(items), "items");
    setField("subtotal_cents", subtotal, "subtotal");
  }
  if (body.frete != null || body.taxa != null) {
    const c = toCents(body.frete != null ? body.frete : body.taxa);
    if (c == null) throw new HttpError(400, "taxa inválida");
    taxa = c;
    setField("taxa_cents", c, "taxa");
    setField("taxa_pendente", 0, "taxa_pendente");
  }
  if (body.items != null || body.frete != null || body.taxa != null) {
    setField("total_cents", subtotal + (taxa || 0), "total");
  }
  if (!sets.length) return json(env, request, { ok: true, order: rowToOrder(row) });
  sets.push("updated_at = ?");
  vals.push(nowIso());
  sets.push("history_json = ?");
  vals.push(pushHistory(row, { event: "editado no painel", fields: changed.slice(0, 20) }));
  vals.push(nsu);
  await env.DB.prepare("UPDATE orders SET " + sets.join(", ") + " WHERE nsu = ?").bind(...vals).run();
  return json(env, request, { ok: true, order: rowToOrder(await getOrderRow(env, nsu)) });
}

async function adminDeleteOrder(env, request, nsu) {
  const res = await env.DB.prepare("DELETE FROM orders WHERE nsu = ?").bind(nsu).run();
  if (!res.meta || !res.meta.changes) throw new HttpError(404, "pedido não encontrado");
  return json(env, request, { ok: true, deleted: nsu });
}

async function adminVerify(env, request, nsu) {
  const row = await getOrderRow(env, nsu);
  if (!row) throw new HttpError(404, "pedido não encontrado");
  if (!row.transaction_nsu && !row.invoice_slug) {
    return json(env, request, { ok: true, order: rowToOrder(row), note: "sem dados de transação ainda" });
  }
  const r = await confirmPayment(env, nsu, row.transaction_nsu, row.invoice_slug, "", "painel");
  return json(env, request, { ok: true, paid: !!r.paid, order: rowToOrder(r.row || row) });
}

async function adminListClients(env, request) {
  const { results } = await env.DB.prepare(
    `SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.client_id = c.id) AS pedidos
     FROM clients c ORDER BY c.nome COLLATE NOCASE LIMIT 2000`
  ).all();
  return json(env, request, { ok: true, clients: results });
}

async function adminPatchClient(env, request, id) {
  const row = await env.DB.prepare("SELECT * FROM clients WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "cliente não encontrado");
  const body = await readJson(request, 4096);
  const nome = body.nome != null ? str(body.nome, 120) : row.nome;
  const telefone = body.telefone != null ? digits(body.telefone, 15) : row.telefone;
  const email = body.email != null ? str(body.email, 160).toLowerCase() : row.email;
  const notes = body.notes != null ? str(body.notes, 1500) : row.notes;
  await env.DB.prepare("UPDATE clients SET nome = ?, telefone = ?, email = ?, notes = ?, updated_at = ? WHERE id = ?")
    .bind(nome, telefone, email, notes, nowIso(), id)
    .run();
  const client = await env.DB.prepare("SELECT * FROM clients WHERE id = ?").bind(id).first();
  return json(env, request, { ok: true, client });
}

async function adminDeleteClient(env, request, id) {
  const res = await env.DB.prepare("DELETE FROM clients WHERE id = ?").bind(id).run();
  if (!res.meta || !res.meta.changes) throw new HttpError(404, "cliente não encontrado");
  await env.DB.prepare("UPDATE orders SET client_id = NULL WHERE client_id = ?").bind(id).run();
  return json(env, request, { ok: true, deleted: id });
}

/* Importa pedidos antigos do localStorage de um aparelho (botão manual no painel). */
async function adminImport(env, request) {
  const body = await readJson(request, 512 * 1024);
  const list = Array.isArray(body.orders) ? body.orders.slice(0, 500) : [];
  let imported = 0;
  let skipped = 0;
  const numbered = await ensureOrderNumbers(env);
  for (const o of list) {
    const legacyId = str(o && (o.orderNsu || o.id), 60);
    if (!legacyId) {
      skipped++;
      continue;
    }
    const nsu = NSU_RE.test(legacyId) ? legacyId : "JA-LOCAL-" + legacyId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 40);
    const exists = await getOrderRow(env, nsu);
    if (exists) {
      skipped++;
      continue;
    }
    let items = [];
    try {
      items = cleanItems(o.items || []);
    } catch (e) {
      items = [];
    }
    const subtotal = items.reduce((s, it) => s + Math.round(it.price * 100) * it.quantity, 0);
    const taxa = toCents(o.taxa != null ? o.taxa : o.frete) || 0;
    const method = METHODS.includes(o.paymentMethod) ? o.paymentMethod : "whatsapp";
    const status = ORDER_STATUSES.includes(o.status) ? o.status : "solicitado";
    const pay = PAYMENT_STATUSES.includes(o.paymentStatus) ? o.paymentStatus : method === "whatsapp" ? "a_combinar" : "pendente";
    const created = str(o.createdAt, 40) || nowIso();
    const clientId = await upsertClient(env, str(o.clientName, 120), o.clientPhone, o.clientEmail);
    await insertOrderNumbered(
      env,
      numbered,
      `nsu, token_hash, created_at, updated_at, method, status, payment_status, client_id, client_name,
        client_phone, client_email, modalidade, address, desired_date, notes, items_json, subtotal_cents, taxa_cents,
        total_cents, price_note, history_json`,
      "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?",
      [
        nsu,
        await sha256(randomToken(18)),
        created,
        nowIso(),
        method,
        status,
        pay,
        clientId,
        str(o.clientName, 120),
        digits(o.clientPhone, 15),
        str(o.clientEmail, 160),
        o.modalidade === "entrega" ? "entrega" : "retirada",
        str(o.address, 300),
        /^\d{4}-\d{2}-\d{2}$/.test(String(o.desiredDate || "")) ? o.desiredDate : "",
        str(o.notes, 1500),
        JSON.stringify(items),
        subtotal,
        taxa,
        subtotal + taxa,
        "importado de aparelho",
        JSON.stringify([{ at: nowIso(), event: "importado do aparelho", legacyId }]),
      ]
    );
    imported++;
  }
  return json(env, request, { ok: true, imported, skipped });
}

async function adminWebhookLog(env, request) {
  const { results } = await env.DB.prepare(
    "SELECT id, received_at, order_nsu, transaction_nsu, slug, verified, result FROM webhook_events ORDER BY id DESC LIMIT 100"
  ).all();
  return json(env, request, { ok: true, events: results });
}

/* ---------------- editor do site (commits no GitHub) ----------------
   O painel envia o JSON completo de cada arquivo alterado + fotos já reduzidas no navegador.
   O Worker confere a sessão, valida tudo e grava UM commit no branch publicado pelo GitHub Pages.
   Segredo: GITHUB_TOKEN (token fine-grained só deste repositório, Contents: read/write; Pages: read opcional). */

const CONTENT_READ = [
  "data/products.json",
  "data/areas.json",
  "data/categories.json",
  "data/carousel.json",
  "data/site.json",
  "data/pausa.json",
  "data/sobre.json",
  "data/sabores-bolos.json",
  "data/faq.json",
];
const CONTENT_WRITE = CONTENT_READ.filter((p) => p !== "data/categories.json");
const IMAGE_PATH_RE = /^assets\/(products\/[a-z0-9][a-z0-9-]{0,99}|carousel|areas|sobre)\/[a-z0-9][a-z0-9-]{0,119}\.(webp|jpg)$/;
const ASSET_RE = /^assets\/[A-Za-z0-9._\/-]{1,200}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CONTENT_BODY = 30 * 1024 * 1024;
const MAX_IMAGE_BYTES = 1600 * 1024;
const MAX_IMAGES = 16;
const COMMIT_PREFIX = "Editor: ";

function ghConfig(env) {
  return {
    token: String(env.GITHUB_TOKEN || "").trim(),
    repo: String(env.GITHUB_REPO || "AlexandreRangel/site-Confeitaria").trim(),
    branch: String(env.GITHUB_BRANCH || "preview").trim(),
    api: String(env.GITHUB_API || "https://api.github.com").replace(/\/+$/, ""),
  };
}

function contentConfigured(env) {
  const cfg = ghConfig(env);
  return !!(cfg.token && /^[\w.-]+\/[\w.-]+$/.test(cfg.repo) && cfg.branch);
}

async function gh(env, method, path, body) {
  const cfg = ghConfig(env);
  const headers = {
    Authorization: "Bearer " + cfg.token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "jana-pedidos-editor",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(cfg.api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    throw new HttpError(502, "GitHub fora do ar agora; tente de novo em instantes");
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

function ghFail(r, what) {
  if (r.status === 401) return new HttpError(503, "a chave do GitHub está inválida ou venceu");
  if (r.status === 403 || r.status === 404) return new HttpError(503, "a chave do GitHub não tem permissão para " + what);
  return new HttpError(502, "o GitHub recusou " + what + " (" + r.status + ")");
}

async function ghOk(env, method, path, body, what) {
  const r = await gh(env, method, path, body);
  if (!r.ok) throw ghFail(r, what);
  return r.data;
}

function repoPath(env) {
  const cfg = ghConfig(env);
  return "/repos/" + cfg.repo;
}

async function headState(env) {
  const cfg = ghConfig(env);
  const base = repoPath(env);
  const ref = await ghOk(env, "GET", base + "/git/ref/heads/" + encodeURIComponent(cfg.branch), undefined, "ler o site");
  const commitSha = ref.object.sha;
  const commit = await ghOk(env, "GET", base + "/git/commits/" + commitSha, undefined, "ler o site");
  const tree = await ghOk(env, "GET", base + "/git/trees/" + commit.tree.sha, undefined, "ler o site");
  const dataEntry = (tree.tree || []).find((e) => e.path === "data" && e.type === "tree");
  const shas = {};
  if (dataEntry) {
    const dataTree = await ghOk(env, "GET", base + "/git/trees/" + dataEntry.sha, undefined, "ler o site");
    for (const e of dataTree.tree || []) if (e.type === "blob") shas["data/" + e.path] = e.sha;
  }
  return { commitSha, treeSha: commit.tree.sha, shas };
}

function bytesToB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function readBlobText(env, sha) {
  const blob = await ghOk(env, "GET", repoPath(env) + "/git/blobs/" + sha, undefined, "ler o site");
  return new TextDecoder().decode(b64ToBytes(String(blob.content || "").replace(/\s+/g, "")));
}

async function gitBlobSha(bytes) {
  const head = new TextEncoder().encode("blob " + bytes.length + "\0");
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head, 0);
  all.set(bytes, head.length);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---- validação: nada que quebre a vitrine passa daqui ---- */

function bad(message) {
  throw new HttpError(400, message);
}

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function optText(v, max, label) {
  if (v == null) return;
  if (typeof v !== "string") bad(label + ": precisa ser texto");
  if (v.length > max) bad(label + ": texto longo demais (máximo " + max + " letras)");
}

function reqText(v, max, label) {
  if (typeof v !== "string" || !v.trim()) bad(label + ": não pode ficar vazio");
  optText(v, max, label);
}

function assetOk(v, label, allowEmpty) {
  if ((v == null || v === "") && allowEmpty) return;
  if (typeof v !== "string" || (!ASSET_RE.test(v) && !/^https:\/\/[^\s"'<>]{4,300}$/.test(v)) || v.includes("..")) {
    bad(label + ": imagem inválida");
  }
}

function dateOk(v, label) {
  if (v == null || v === "") return;
  if (typeof v !== "string" || !YMD_RE.test(v) || isNaN(Date.parse(v + "T12:00:00Z"))) bad(label + ": data inválida");
}

function linkOk(v, label) {
  if (v == null || v === "") return;
  if (typeof v !== "string" || v.length > 400) bad(label + ": link inválido");
  if (/^https:\/\/[^\s"'<>]+$/i.test(v)) return;
  if (/^\/?[a-z0-9][a-z0-9\/?=&#._%-]*$/i.test(v)) return;
  bad(label + ": use um link começando com https:// ou um endereço do site");
}

function validateProducts(list) {
  if (!Array.isArray(list) || list.length > 1500) bad("lista de produtos inválida");
  const ids = new Set();
  const slugs = new Set();
  list.forEach((p, i) => {
    if (!isObj(p)) bad("produto " + (i + 1) + " inválido");
    const label = "Produto «" + String(p.name || i + 1).slice(0, 60) + "»";
    if (!ID_RE.test(String(p.id || ""))) bad(label + ": código interno inválido");
    if (!ID_RE.test(String(p.slug || ""))) bad(label + ": endereço da página inválido");
    if (ids.has(p.id)) bad(label + ": código repetido");
    if (slugs.has(p.slug)) bad(label + ": já existe outro produto com o mesmo endereço");
    ids.add(p.id);
    slugs.add(p.slug);
    reqText(p.name, 160, label + " (nome)");
    if (typeof p.price !== "number" || !Number.isFinite(p.price) || p.price < 0 || p.price > 100000) bad(label + ": preço inválido");
    optText(p.description, 8000, label + " (descrição)");
    if (!Array.isArray(p.images) || !p.images.length || p.images.length > 12) bad(label + ": precisa de 1 a 12 fotos");
    p.images.forEach((src) => assetOk(src, label + " (foto)"));
    if (p.imagesAlt != null) {
      if (!Array.isArray(p.imagesAlt) || p.imagesAlt.length > 12) bad(label + ": descrições das fotos inválidas");
      p.imagesAlt.forEach((a) => optText(a, 200, label + " (descrição da foto)"));
    }
    if (p.categoryIds != null) {
      if (!Array.isArray(p.categoryIds) || p.categoryIds.length > 20) bad(label + ": categorias inválidas");
      p.categoryIds.forEach((c) => {
        if (!ID_RE.test(String(c))) bad(label + ": categoria inválida");
      });
    }
    if (p.categoryId != null && !ID_RE.test(String(p.categoryId))) bad(label + ": categoria inválida");
    if (p.active != null && typeof p.active !== "boolean") bad(label + ": campo «mostrar no site» inválido");
    if (p.aceitaImagemPersonalizacao != null && typeof p.aceitaImagemPersonalizacao !== "boolean") {
      bad(label + ": campo de imagem para personalização inválido");
    }
    if (p.minQty != null) {
      if (typeof p.minQty !== "number" || !Number.isFinite(p.minQty) || p.minQty < 2 || p.minQty > 1000 || Math.floor(p.minQty) !== p.minQty) {
        bad(label + ": quantidade mínima inválida");
      }
    }
    if (p.tags != null && (!Array.isArray(p.tags) || p.tags.some((t) => typeof t !== "string" || t.length > 80))) {
      bad(label + ": palavras-chave inválidas");
    }
  });
}

function validateCarousel(list) {
  if (!Array.isArray(list) || list.length > 80) bad("lista de banners inválida");
  const ids = new Set();
  list.forEach((s, i) => {
    if (!isObj(s)) bad("banner " + (i + 1) + " inválido");
    const label = "Banner " + (i + 1);
    if (!ID_RE.test(String(s.id || "")) || ids.has(s.id)) bad(label + ": código inválido");
    ids.add(s.id);
    if (s.tipo != null && s.tipo !== "produto" && s.tipo !== "imagem") bad(label + ": tipo de banner inválido");
    const isProduct = s.tipo === "produto";
    if (isProduct) {
      if (!ID_RE.test(String(s.productSlug || ""))) bad(label + ": escolha o produto");
      assetOk(s.image, label + " (imagem do computador)", true);
    } else {
      assetOk(s.image, label + " (imagem do computador)");
    }
    assetOk(s.imageMobile, label + " (imagem do celular)", true);
    assetOk(s.imageW900, label + " (imagem reduzida)", true);
    assetOk(s.imageMobileW900, label + " (imagem do celular reduzida)", true);
    optText(s.title, 200, label + " (descrição)");
    if (s.pagina != null && !ID_RE.test(String(s.pagina))) bad(label + ": página inválida");
    if (s.linkTipo != null && !["produto", "categoria", "url", "nenhum"].includes(s.linkTipo)) bad(label + ": tipo de link inválido");
    if (s.productSlug != null && s.productSlug !== "" && !ID_RE.test(String(s.productSlug))) bad(label + ": produto inválido");
    if (s.linkCategory != null && s.linkCategory !== "" && !ID_RE.test(String(s.linkCategory))) bad(label + ": categoria inválida");
    if (s.linkTipo === "url" && !s.url) bad(label + ": falta o link");
    linkOk(s.url, label);
    if (s.overrides != null) {
      if (!isObj(s.overrides)) bad(label + ": alterações do banner inválidas");
      const o = s.overrides;
      optText(o.title, 200, label + " (nome)");
      optText(o.description, 800, label + " (descrição)");
      assetOk(o.image, label + " (foto)", true);
      assetOk(o.imageMobile, label + " (foto do celular)", true);
      if (o.price != null && (typeof o.price !== "number" || !Number.isFinite(o.price) || o.price <= 0)) {
        bad(label + ": preço inválido");
      }
      linkOk(o.url, label + " (link)");
    }
    if (s.foto != null) s.foto = normalizeCarouselFoto(s.foto, label);
    if (s.order != null && !Number.isFinite(s.order)) bad(label + ": ordem inválida");
  });
}

/* Enquadramento e ajustes da foto do banner. Aceita, limita e grava só as chaves conhecidas. */
const FOTO_CAMPOS = {
  x: { min: 0, max: 100, def: 50, step: 0.1 },
  y: { min: 0, max: 100, def: 50, step: 0.1 },
  zoom: { min: 1, max: 4, def: 1, step: 0.05 },
  brilho: { min: 0.25, max: 2, def: 1, step: 0.01 },
  contraste: { min: 0.25, max: 2, def: 1, step: 0.01 },
  saturacao: { min: 0, max: 2, def: 1, step: 0.01 },
  vibrancia: { min: 0, max: 2, def: 1, step: 0.01 },
  gamma: { min: 0.3, max: 2.5, def: 1, step: 0.01 },
};

function clampFotoValue(key, value) {
  const spec = FOTO_CAMPOS[key];
  const n = typeof value === "number" ? value : parseFloat(value);
  if (!spec || !Number.isFinite(n)) return spec ? spec.def : null;
  const clamped = Math.min(spec.max, Math.max(spec.min, n));
  const dec = spec.step < 0.1 ? 2 : 1;
  return Number((Math.round(clamped / spec.step) * spec.step).toFixed(dec));
}

function normalizeCarouselFoto(foto, label) {
  if (!isObj(foto)) bad(label + ": enquadramento da foto inválido");
  const out = {};
  let changed = false;
  Object.keys(FOTO_CAMPOS).forEach((k) => {
    if (foto[k] == null || foto[k] === "") return;
    const v = clampFotoValue(k, foto[k]);
    const def = FOTO_CAMPOS[k].def;
    if (Math.abs(v - def) < 0.0005) return;
    out[k] = v;
    changed = true;
  });
  return changed ? out : undefined;
}

const RESERVED_AREA_SLUGS = new Set([
  "painel", "produto", "produtos", "encomendas", "pagamento", "sobre-nos", "sobre",
  "assets", "css", "js", "data", "tests", "test", "central", "docs", "screenshots",
  "scripts", "area", "areas", "catalogo", "index", "404", "admin", "login", "api",
  "corporativo", "personalizado-para-empresas", "cestas-presentes", "combos-festa",
  "doces-festa", "festa-personalizada", "sobremesas", "favicon", "robots", "sitemap",
  "perguntas-frequentes",
  "busca",
  "politica-de-cancelamento",
]);

function isReservedAreaSlug(slug) {
  return !slug || RESERVED_AREA_SLUGS.has(String(slug));
}

function validateAreas(list) {
  if (!Array.isArray(list) || !list.length || list.length > 30) bad("lista de categorias inválida");
  const ids = new Set();
  const slugs = new Set();
  list.forEach((a, i) => {
    if (!isObj(a)) bad("categoria " + (i + 1) + " inválida");
    const label = "Categoria «" + String(a.name || i + 1).slice(0, 40) + "»";
    if (!ID_RE.test(String(a.id || "")) || ids.has(a.id)) bad(label + ": código inválido");
    ids.add(a.id);
    if (!ID_RE.test(String(a.slug || ""))) bad(label + ": endereço inválido");
    if (slugs.has(a.slug)) bad(label + ": endereço repetido");
    slugs.add(a.slug);
    if (isReservedAreaSlug(a.slug) || isReservedAreaSlug(a.id)) bad(label + ": este endereço é reservado pelo site");
    reqText(a.name, 80, label + " (nome)");
    optText(a.description, 800, label + " (descrição)");
    assetOk(a.image, label + " (foto)");
    if (!Array.isArray(a.sourceCategoryIds) || a.sourceCategoryIds.some((c) => !ID_RE.test(String(c)))) bad(label + ": vínculo inválido");
    if (a.enabled != null && typeof a.enabled !== "boolean") bad(label + ": visibilidade inválida");
    if (a.productSort != null) {
      if (!["manual", "alfa", "preco-asc", "preco-desc"].includes(a.productSort)) bad(label + ": ordem dos produtos inválida");
    }
    if (a.productOrder != null) {
      if (!Array.isArray(a.productOrder) || a.productOrder.length > 300) bad(label + ": lista de ordem dos produtos inválida");
      const seen = new Set();
      a.productOrder.forEach((slug) => {
        if (!ID_RE.test(String(slug || ""))) bad(label + ": código de produto inválido na ordem");
        if (seen.has(slug)) bad(label + ": produto repetido na ordem");
        seen.add(slug);
      });
    }
    if (a.ativacao != null) {
      if (!isObj(a.ativacao) || !["desligado", "ligado", "datas"].includes(a.ativacao.modo)) bad(label + ": ligar/desligar inválido");
      dateOk(a.ativacao.inicio, label + " (início)");
      dateOk(a.ativacao.fim, label + " (fim)");
      if (a.ativacao.modo === "datas") {
        if (!a.ativacao.inicio || !a.ativacao.fim) bad(label + ": escolha a data de início e a de fim");
        if (a.ativacao.inicio > a.ativacao.fim) bad(label + ": a data de fim vem antes do início");
      }
    }
  });
}

function validatePausa(p) {
  if (!isObj(p)) bad("pausa inválida");
  if (typeof p.ativo !== "boolean") bad("pausa: ligado/desligado inválido");
  dateOk(p.inicio, "pausa (início)");
  dateOk(p.fim, "pausa (fim)");
  if (p.inicio && p.fim && p.inicio > p.fim) bad("pausa: a data de fim vem antes do início");
  optText(p.mensagem, 300, "pausa (recado)");
  if (!Array.isArray(p.periodos) || p.periodos.length > 40) bad("pausa: períodos inválidos");
  p.periodos.forEach((x) => {
    if (!isObj(x)) bad("pausa: período inválido");
    dateOk(x.inicio, "pausa programada (início)");
    dateOk(x.fim, "pausa programada (fim)");
    if (!x.inicio && !x.fim) bad("pausa programada: escolha as datas");
    if (x.inicio && x.fim && x.inicio > x.fim) bad("pausa programada: a data de fim vem antes do início");
    optText(x.mensagem, 300, "pausa programada (recado)");
  });
  if (typeof p.fimDeSemana !== "boolean") bad("pausa: domingo inválido");
  if (p.planilhaCsv && !/^https:\/\/[^\s"'<>]+$/.test(String(p.planilhaCsv))) bad("pausa: link da planilha inválido");
  if (p.datasBloqueadas != null) {
    if (!Array.isArray(p.datasBloqueadas) || p.datasBloqueadas.length > 200) bad("pausa: datas bloqueadas inválidas");
    const seen = new Set();
    p.datasBloqueadas.forEach((x, i) => {
      if (!isObj(x)) bad("pausa: data bloqueada inválida");
      dateOk(x.data, "data bloqueada");
      if (!x.data) bad("data bloqueada " + (i + 1) + ": escolha a data");
      if (seen.has(x.data)) bad("data bloqueada repetida: " + x.data);
      seen.add(x.data);
      optText(x.motivo, 200, "data bloqueada (motivo)");
    });
  }
}

function validateSite(s) {
  if (!isObj(s)) bad("textos do site inválidos");
  reqText(s.brandName, 80, "Nome da loja");
  optText(s.slogan, 160, "Slogan");
  optText(s.tagline, 160, "Slogan");
  if (!isObj(s.contato)) bad("contato inválido");
  if (!/^55\d{10,11}$/.test(String(s.contato.whatsapp || ""))) bad("WhatsApp: use 55 + DDD + número, só dígitos");
  optText(s.contato.whatsappLabel, 40, "WhatsApp (como aparece)");
  if (!isObj(s.contato.instagram)) bad("Instagram inválido");
  optText(s.contato.instagram.handle, 60, "Instagram");
  if (!/^https:\/\/(www\.)?instagram\.com\/[A-Za-z0-9._]{1,60}\/?$/.test(String(s.contato.instagram.url || ""))) bad("Instagram: link inválido");
  if (!isObj(s.address)) bad("endereço inválido");
  ["street", "neighborhood", "city", "state", "note"].forEach((k) => optText(s.address[k], 160, "Endereço"));
  ["copyright", "hours", "footerAddress", "footerMapQuery"].forEach((k) => optText(s[k], 200, "Texto do rodapé"));
  ["paymentsNote", "pixDisclaimer", "pixNote", "paidDisclaimer", "requestDisclaimer", "privacyNote", "heroVisitTitle", "heroVisitSubtitle"].forEach((k) => optText(s[k], 800, "Texto"));
  if (!isObj(s.entrega)) bad("entrega inválida");
  if (s.entrega.taxa !== null && (typeof s.entrega.taxa !== "number" || !Number.isFinite(s.entrega.taxa) || s.entrega.taxa < 0 || s.entrega.taxa > 2000)) {
    bad("Taxa de entrega inválida");
  }
  if (s.instagramGallery != null) {
    if (!Array.isArray(s.instagramGallery) || s.instagramGallery.length > 24) bad("fotos do Instagram inválidas");
    s.instagramGallery.forEach((src) => assetOk(src, "Foto do Instagram"));
  }
}

function validateSobre(s) {
  if (!isObj(s)) bad("Sobre nós inválido");
  optText(s.headline, 200, "Sobre nós (título)");
  optText(s.lead, 2000, "Sobre nós (abertura)");
  if (s.portrait != null) {
    if (!isObj(s.portrait)) bad("Sobre nós: foto inválida");
    assetOk(s.portrait.src, "Sobre nós (foto)", true);
    optText(s.portrait.alt, 200, "Sobre nós (descrição da foto)");
  }
  if (!Array.isArray(s.story || []) || (s.story || []).length > 30) bad("Sobre nós: história inválida");
  (s.story || []).forEach((t) => optText(t, 4000, "Sobre nós (história)"));
  optText(s.introText, 4000, "Sobre nós (texto acima de Trabalhos)");
  if (s.introPhotos != null) {
    if (!Array.isArray(s.introPhotos) || s.introPhotos.length > 24) bad("Sobre nós: fotos acima de Trabalhos inválidas");
    s.introPhotos.forEach((w) => {
      if (!isObj(w)) bad("Sobre nós: foto acima de Trabalhos inválida");
      assetOk(w.src, "Sobre nós (foto acima de Trabalhos)");
      optText(w.alt, 200, "Sobre nós (descrição da foto)");
    });
  }
  if (s.instagramGallery != null) {
    if (!Array.isArray(s.instagramGallery) || s.instagramGallery.length > 24) bad("Sobre nós: fotos do Instagram inválidas");
    s.instagramGallery.forEach((src) => assetOk(src, "Sobre nós (Instagram)"));
  }
  if (!Array.isArray(s.workGallery || []) || (s.workGallery || []).length > 40) bad("Sobre nós: galeria inválida");
  (s.workGallery || []).forEach((w) => {
    if (!isObj(w)) bad("Sobre nós: foto da galeria inválida");
    assetOk(w.src, "Sobre nós (galeria)");
    optText(w.alt, 200, "Sobre nós (descrição da foto)");
    if (w.productSlug && !ID_RE.test(String(w.productSlug))) bad("Sobre nós: produto inválido");
    if (w.url != null && w.url !== "" && (typeof w.url !== "string" || w.url.length > 500 || !/^https:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i.test(w.url))) bad("Sobre nós: o link externo da galeria precisa começar com https://");
  });
  if (!Array.isArray(s.press || []) || (s.press || []).length > 40) bad("Sobre nós: imprensa inválida");
  (s.press || []).forEach((x) => {
    if (!isObj(x)) bad("Sobre nós: item de imprensa inválido");
    optText(x.title, 200, "Imprensa (título)");
    optText(x.outlet, 120, "Imprensa (veículo)");
    if (x.url && !/^https:\/\/[^\s"'<>]+$/.test(String(x.url))) bad("Imprensa: o link precisa começar com https://");
  });
}

function validateSabores(s) {
  if (!isObj(s)) bad("recheios inválidos");
  optText(s.label, 80, "Recheios (título)");
  if (!Array.isArray(s.flavors) || s.flavors.length > 80) bad("lista de recheios inválida");
  s.flavors.forEach((f) => {
    if (!isObj(f)) bad("recheio inválido");
    reqText(f.nome, 80, "Recheio (nome)");
    optText(f.descricao, 300, "Recheio (descrição)");
  });
}


function validateFaq(list) {
  if (!Array.isArray(list) || list.length > 30) bad("lista de perguntas frequentes inválida (máximo 30)");
  const ids = new Set();
  list.forEach((item, i) => {
    if (!isObj(item)) bad("pergunta " + (i + 1) + " inválida");
    const label = "Pergunta " + (i + 1);
    if (!ID_RE.test(String(item.id || "")) || ids.has(item.id)) bad(label + ": código inválido");
    ids.add(item.id);
    reqText(item.question, 200, label + " (pergunta)");
    reqText(item.answer, 1200, label + " (resposta)");
  });
}

const VALIDATORS = {
  "data/products.json": validateProducts,
  "data/carousel.json": validateCarousel,
  "data/areas.json": validateAreas,
  "data/pausa.json": validatePausa,
  "data/site.json": validateSite,
  "data/sobre.json": validateSobre,
  "data/sabores-bolos.json": validateSabores,
  "data/faq.json": validateFaq,
};

function imageKind(bytes) {
  if (bytes.length > 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "webp";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  return "";
}


function htmlEscape(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const AREA_PAGE_TEMPLATE = "<!DOCTYPE html>\n<html lang=\"pt-BR\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n  <meta name=\"theme-color\" content=\"#fdf6ec\">\n  <meta name=\"description\" content=\"__NAME__ da Jana Abreu Confeitaria em Brasília.\">\n  <title>__NAME__ · Jana Abreu Confeitaria</title>\n  <link rel=\"icon\" href=\"../assets/favicon.svg\" type=\"image/svg+xml\">\n  <link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">\n  <link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>\n  <link href=\"https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400&family=DM+Sans:ital,opsz,wght@0,9..40,400;0,9..40,500;0,9..40,600;1,9..40,400&display=swap\" rel=\"stylesheet\">\n  <link rel=\"stylesheet\" href=\"../css/base.css\">\n  <link rel=\"stylesheet\" href=\"../css/layout.css\">\n  <link rel=\"stylesheet\" href=\"../css/components.css\">\n</head>\n<body data-page=\"area\" data-area=\"__SLUG__\" data-root=\"../\">\n  <a class=\"skip-link\" href=\"#area\">Ir para __NAME__</a>\n  <header id=\"topo\" class=\"topo\">\n    <div class=\"topo__inner\">\n      <button class=\"topo__menu\" type=\"button\" aria-expanded=\"false\" aria-controls=\"menu-principal\" data-action=\"toggle-menu\">\n        <span class=\"sr-only\">Abrir menu</span>\n        <span class=\"topo__menu-bar\" aria-hidden=\"true\"></span>\n      </button>\n      <a class=\"topo__brand\" href=\"../\">\n        <img class=\"topo__brand-logo\" data-bind=\"logo\" src=\"../assets/brand/logo-jana-abreu.png\" alt=\"Jana Abreu Confeitaria\" width=\"220\" height=\"84\">\n        <span class=\"topo__brand-tag\" data-bind=\"slogan\">A vida é mais doce quando compartilhada</span>\n      </a>\n      <nav id=\"menu-principal\" class=\"topo__nav\" aria-label=\"Principal\">\n        <a href=\"../\">Início</a>\n        <div class=\"topo__categories\">\n          <button type=\"button\" class=\"topo__categories-btn\" aria-expanded=\"false\" aria-haspopup=\"true\" aria-controls=\"menu-categorias\" data-action=\"toggle-categories\">Categorias</button>\n          <div id=\"menu-categorias\" class=\"categorias-menu\" hidden>\n            <a href=\"../corporate/\">Corporativo</a>\n            <a href=\"../bolos/\">Bolos</a>\n            <a href=\"../cestas/\">Cestas</a>\n            <a href=\"../doces-personalizados/\">Doces personalizados</a>\n          </div>\n        </div>\n        <div class=\"topo__busca\">\n          <a class=\"topo__busca-abrir\" href=\"../busca/\" data-action=\"open-search\" aria-label=\"Buscar\">\n            <svg class=\"topo__busca-icon\" viewBox=\"0 0 24 24\" width=\"22\" height=\"22\" aria-hidden=\"true\" focusable=\"false\"><circle cx=\"10.5\" cy=\"10.5\" r=\"6.25\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\"></circle><path d=\"M15.2 15.2 20 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\"></path></svg>\n            <span class=\"sr-only\">Buscar</span>\n          </a>\n        </div>\n        <a href=\"../sobre-nos/\">Sobre nós</a>\n      </nav>\n      <div class=\"topo__actions\">\n        <a class=\"icon-link\" data-bind=\"instagram-link\" href=\"https://www.instagram.com/janaabreuconfeitaria/\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"Instagram @janaabreuconfeitaria\">\n          <img src=\"../assets/icons/instagram.svg\" alt=\"\" width=\"22\" height=\"22\">\n          <span class=\"icon-link__label\" data-bind=\"instagram-handle\">@janaabreuconfeitaria</span>\n        </a>\n        <button class=\"cart-button\" type=\"button\" data-action=\"open-cart\" aria-controls=\"encomendas\" aria-expanded=\"false\">\n          <img src=\"../assets/icons/cart.svg\" alt=\"\" width=\"22\" height=\"22\">\n          <span class=\"sr-only\">Abrir encomendas</span>\n          <span class=\"cart-button__count\" data-bind=\"cart-count\" aria-live=\"polite\">0</span>\n        </button>\n      </div>\n    </div>\n  </header>\n  <main>\n    <section id=\"area\" class=\"area-page\">\n      <h1 id=\"area-titulo\" data-bind=\"area-title\">__NAME__</h1>\n            <section id=\"hero-carrossel\" class=\"hero hero--compact\" aria-roledescription=\"carrossel\" aria-label=\"Fotos da área\">\n        <div class=\"hero__media\">\n          <div class=\"hero__track\" data-bind=\"carousel\"></div>\n          <div class=\"hero__controls\">\n            <button type=\"button\" class=\"hero__arrow\" data-action=\"carousel-prev\" aria-label=\"Slide anterior\">‹</button>\n            <div class=\"hero__dots\" data-bind=\"carousel-dots\"></div>\n            <button type=\"button\" class=\"hero__arrow\" data-action=\"carousel-next\" aria-label=\"Próximo slide\">›</button>\n          </div>\n        </div>\n      </section>\n      <div class=\"product-grid\" data-bind=\"products\"></div>\n    </section>\n  </main>\n    <footer id=\"rodape\" class=\"rodape\">\n    <p class=\"rodape__line\">\n      <span data-bind=\"city-state\">Brasília DF</span>\n      <a class=\"rodape__social\" data-bind=\"instagram-link\" href=\"https://www.instagram.com/janaabreuconfeitaria/\" target=\"_blank\" rel=\"noopener noreferrer\">\n        <svg class=\"rodape__icon\" viewBox=\"0 0 24 24\" width=\"16\" height=\"16\" aria-hidden=\"true\" focusable=\"false\"><path fill=\"currentColor\" d=\"M7 3h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4zm10 1.8H7A2.2 2.2 0 0 0 4.8 7v10A2.2 2.2 0 0 0 7 19.2h10A2.2 2.2 0 0 0 19.2 17V7A2.2 2.2 0 0 0 17 4.8zM12 8.2A3.8 3.8 0 1 1 8.2 12 3.8 3.8 0 0 1 12 8.2zm0 1.6A2.2 2.2 0 1 0 14.2 12 2.2 2.2 0 0 0 12 9.8zm4.55-3.15a.9.9 0 1 1-.9.9.9.9 0 0 1 .9-.9z\"/></svg>\n        <span data-bind=\"instagram-handle\">@janaabreuconfeitaria</span>\n      </a>\n      <a class=\"rodape__social\" data-bind=\"whatsapp-link\" href=\"https://wa.me/5561981246112\" target=\"_blank\" rel=\"noopener noreferrer\">\n        <svg class=\"rodape__icon\" viewBox=\"0 0 24 24\" width=\"16\" height=\"16\" aria-hidden=\"true\" focusable=\"false\"><path fill=\"currentColor\" d=\"M12.04 3A8.96 8.96 0 0 0 3.1 12.1a8.9 8.9 0 0 0 1.22 4.5L3 21.1l4.64-1.22A9 9 0 1 0 12.04 3zm0 1.64A7.32 7.32 0 0 1 19.36 12a7.32 7.32 0 0 1-12.6 5.05l-.26-.2-2.74.72.73-2.67-.17-.27A7.3 7.3 0 0 1 12.04 4.64zm-2.5 3.5c-.2 0-.52.08-.79.4s-.95.93-.95 2.26.97 2.63 1.1 2.81 1.9 3.05 4.7 4.16c2.32.92 2.8.74 3.3.69s1.62-.66 1.85-1.3.23-1.18.16-1.3-.27-.2-.56-.35-1.62-.8-1.87-.89-.43-.13-.62.14-.71.89-.87 1.07-.32.2-.6.07a6.05 6.05 0 0 1-1.78-1.1 6.68 6.68 0 0 1-1.23-1.53c-.13-.22 0-.34.1-.45s.22-.27.33-.4.14-.22.22-.37.04-.28-.02-.4-.6-1.48-.85-2.03c-.22-.52-.45-.45-.62-.46z\"/></svg>\n        <span data-bind=\"whatsapp-label\">(61) 98124-6112</span>\n      </a>\n    </p>\n    <div class=\"rodape__mapa\" data-bind=\"footer-map\" hidden>\n      <div class=\"rodape__endereco\">\n        <span data-bind=\"footer-address\"></span>\n        <a class=\"rodape__mapa-link\" data-bind=\"footer-map-link\" href=\"https://www.google.com/maps/search/?api=1&query=Jana+Abreu+Confeitaria+Guar%C3%A1+II+QE+15+Cj+I+24+Bras%C3%ADlia\" target=\"_blank\" rel=\"noopener noreferrer\">Ver no Google Maps</a>\n      </div>\n      <div class=\"rodape__mapa-frame\">\n        <iframe data-bind=\"footer-map-embed\" title=\"Mapa da Jana Abreu Confeitaria no Google Maps\" loading=\"lazy\" referrerpolicy=\"no-referrer-when-downgrade\"></iframe>\n      </div>\n    </div>\n    <p class=\"rodape__credits\">\n      <span data-bind=\"copyright\">© 2026 Jana Abreu</span>\n      <a class=\"rodape__faq\" href=\"../perguntas-frequentes/\">Perguntas frequentes</a>\n      <a class=\"rodape__faq\" href=\"../politica-de-cancelamento/\">Política de cancelamento</a>\n      <a class=\"rodape-loja-link\" href=\"../painel/\">Área da loja</a>\n    </p>\n  </footer>\n\n  <aside id=\"encomendas\" class=\"drawer\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"encomendas-titulo\" hidden>\n    <div class=\"drawer__panel\">\n      <header class=\"drawer__head\">\n        <h2 id=\"encomendas-titulo\">Encomendas</h2>\n        <button type=\"button\" class=\"modal__close\" data-action=\"close-cart\" aria-label=\"Fechar encomendas\">×</button>\n      </header>\n      <div class=\"drawer__items\" data-bind=\"cart-items\"></div>\n      <p class=\"drawer__total\"><span data-bind=\"cart-total-label\">Total</span>: <strong data-bind=\"cart-total\">R$ 0,00</strong></p>\n      <form id=\"checkout-form\" class=\"checkout\">\n        <label>Nome <input name=\"nome\" type=\"text\" required autocomplete=\"name\"></label>\n        <label>Telefone <input name=\"telefone\" type=\"tel\" required autocomplete=\"tel\" placeholder=\"(61) 90000-0000\"></label>\n        <label>E-mail <input name=\"email\" type=\"email\" autocomplete=\"email\" placeholder=\"opcional\"></label>\n                <fieldset class=\"checkout__modalidade\">\n          <legend id=\"modalidade-legend\">Como prefere receber?</legend>\n          <div class=\"checkout__radios\" role=\"radiogroup\" aria-required=\"true\" aria-labelledby=\"modalidade-legend\">\n            <label class=\"checkout__radio\">\n              <input type=\"radio\" name=\"modalidade\" value=\"retirada\" required>\n              <span>Retirada</span>\n            </label>\n            <label class=\"checkout__radio\">\n              <input type=\"radio\" name=\"modalidade\" value=\"entrega\" required>\n              <span>Entrega</span>\n            </label>\n          </div>\n        </fieldset>\n        <label data-bind=\"checkout-address\" hidden>\n          <span>Endereço de entrega</span>\n          <input name=\"endereco\" type=\"text\" autocomplete=\"street-address\" placeholder=\"Bairro, cidade\">\n        </label>\n        <label data-bind=\"checkout-region\" hidden>\n          <span>Região de entrega</span>\n          <select name=\"regiao\">\n            <option value=\"\">Escolha a região</option>\n          </select>\n        </label>\n        <label>\n          <span data-bind=\"checkout-date-caption\">Data desejada</span>\n          <input name=\"data\" type=\"date\" lang=\"pt-BR\" autocomplete=\"off\">\n          <span class=\"checkout__hint\">Calendário do aparelho · no Brasil aparece dia/mês/ano.</span>\n        </label>\n        <p class=\"checkout__fee\" data-bind=\"checkout-fee\" hidden></p>\n        <label>Observações <textarea name=\"observacoes\" rows=\"3\" placeholder=\"Sabores, tema, retirada ou entrega…\"></textarea></label>\n        <p class=\"checkout__privacy\" data-bind=\"privacy-note\">Usamos nome, telefone e o que você escrever só para a Jana responder esta solicitação. Não publicamos sua lista de pedidos.</p>\n        <p class=\"checkout__note\" data-bind=\"payments\"></p>\n        <p class=\"checkout__note checkout__unpriced\" data-bind=\"checkout-unpriced\" hidden>Este pedido inclui itens sob consulta, sem preço fixo. Não é possível pagar online. Envie a solicitação pelo WhatsApp.</p>\n        <p class=\"checkout__status\" data-bind=\"checkout-status\" role=\"status\" aria-live=\"polite\"></p>\n        <div class=\"checkout__pix\" data-bind=\"pix-block\" hidden>\n          <h3>Pagar com Pix</h3>\n          <p class=\"checkout__pix-note\" data-bind=\"pix-note\">Pague o valor indicado. Depois toque em Já paguei e envie o comprovante pelo WhatsApp.</p>\n          <div class=\"checkout__pix-qr\">\n            <img data-bind=\"pix-qr\" alt=\"QR Code Pix\" width=\"220\" height=\"220\">\n          </div>\n          <p class=\"checkout__pix-value\" data-bind=\"pix-value\"></p>\n          <label class=\"checkout__pix-code-label\" for=\"pix-payload\">Código Pix (copia e cola)</label>\n          <textarea id=\"pix-payload\" class=\"checkout__pix-code\" data-bind=\"pix-payload\" readonly rows=\"3\"></textarea>\n          <button type=\"button\" class=\"btn btn--outline\" data-action=\"copy-pix\">Copiar código Pix</button>\n          <p class=\"checkout__pix-status\" data-bind=\"pix-copy-status\" role=\"status\" aria-live=\"polite\"></p>\n        </div>\n        <div class=\"checkout__submit\">\n          <fieldset class=\"checkout__pay-method\" data-bind=\"pay-method\" hidden>\n            <legend id=\"pagamento-legend\">Como prefere pagar?</legend>\n            <div class=\"checkout__pay-options\" role=\"radiogroup\" aria-required=\"true\" aria-labelledby=\"pagamento-legend\">\n              <label class=\"checkout__radio\" data-bind=\"pay-option-pix\">\n                <input type=\"radio\" name=\"pagamento\" value=\"pix\">\n                <span>Pagar com Pix</span>\n              </label>\n              <label class=\"checkout__radio\" data-bind=\"pay-option-infinitepay\">\n                <input type=\"radio\" name=\"pagamento\" value=\"infinitepay\">\n                <span>Pagar com cartão</span>\n              </label>\n            </div>\n          </fieldset>\n          <p class=\"checkout__disclaimer\" data-bind=\"request-disclaimer\">Esta é uma solicitação de encomenda. A confirmação depende da disponibilidade e da confirmação da Jana pelo WhatsApp.</p>\n          <p class=\"checkout__privacy\"><a href=\"../politica-de-cancelamento/\">Política de cancelamento</a></p>\n          <button type=\"submit\" class=\"btn btn--solid btn--whatsapp\" data-bind=\"checkout-submit\">Enviar solicitação no WhatsApp</button>\n        </div>\n      </form>\n    </div>\n  </aside>\n  <div class=\"backdrop\" data-action=\"close-cart\" hidden></div>\n\n  <script defer src=\"../js/background-hydra.js\"></script>\n  <script defer src=\"../js/utils.js\"></script>\n  <script defer src=\"../js/busca.js\"></script>\n  <script defer src=\"../js/pix.js\"></script>\n  <script defer src=\"../js/pagamento.js\"></script>\n  <script defer src=\"../js/pausa.js\"></script>\n  <script defer src=\"../js/vendor/qrcode-generator.js\"></script>\n  <script defer src=\"../js/cart.js\"></script>\n  <script defer src=\"../js/store.js\"></script>\n  <script defer src=\"../js/central.js\"></script>\n  <script defer src=\"../js/app.js\"></script>\n</body>\n</html>\n";

function areaPageHtml(slug, name) {
  const safeSlug = String(slug || "");
  const safeName = htmlEscape(name || "Categoria");
  return AREA_PAGE_TEMPLATE.replace(/__SLUG__/g, safeSlug).replace(/__NAME__/g, safeName);
}

const PRODUCT_PAGE_RE = /^produto\/[a-z0-9][a-z0-9-]{0,119}\/index\.html$/;
const AREA_PAGE_FILE_RE = /^[a-z0-9][a-z0-9-]{0,119}\/index\.html$/;
const PUBLIC_ORIGIN = "https://janaabreuconfeitaria.com.br";
const DEFAULT_OG_IMAGE = PUBLIC_ORIGIN + "/assets/products/tabua-signature/01.webp";

function isEditorGeneratedPath(path) {
  const p = String(path || "");
  if (p === "sitemap.xml") return true;
  if (p === "perguntas-frequentes/index.html") return true;
  if (PRODUCT_PAGE_RE.test(p)) return true;
  if (AREA_PAGE_FILE_RE.test(p)) {
    const slug = p.slice(0, p.indexOf("/"));
    return !isReservedAreaSlug(slug);
  }
  return false;
}

function productQueryUrl(slug) {
  return PUBLIC_ORIGIN + "/produto/?slug=" + encodeURIComponent(String(slug || ""));
}

function hasFixedProductPrice(product) {
  const price = product && product.price;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return false;
  const label = String(product.priceLabel || product.precoLabel || "");
  if (/\ba combinar\b|\bsob consulta\b/i.test(label)) return false;
  return true;
}

function formatProductBRL(value) {
  return Number(value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function areaForPublishedProduct(product, areas) {
  const ids = [];
  if (product && product.categoryId) ids.push(product.categoryId);
  if (product && Array.isArray(product.categoryIds)) ids.push.apply(ids, product.categoryIds);
  if (product && product.category) ids.push(product.category);
  return (areas || []).find((area) => area && (ids.indexOf(area.id) !== -1 || ids.indexOf(area.slug) !== -1)) || null;
}

function buildProductJsonLd(product, brand) {
  const url = productQueryUrl(product.slug);
  const data = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: String(product.name || ""),
    description: String(product.description || "").trim(),
    brand: { "@type": "Brand", name: brand },
    url: url,
    offers: {
      "@type": "Offer",
      priceCurrency: "BRL",
      availability: "https://schema.org/InStock",
      url: url,
    },
  };
  if (product.images && product.images[0]) {
    data.image = PUBLIC_ORIGIN + "/" + String(product.images[0]).replace(/^\//, "");
  }
  if (hasFixedProductPrice(product)) data.offers.price = Number(product.price);
  return data;
}

function fillProductPageTemplate(template, product, areas, site) {
  const brand = (site && site.brandName) || "Jana Abreu Confeitaria";
  const name = String(product.name || "Produto");
  const desc = String(product.description || "").trim() || (name + " · " + brand);
  const title = name + " · " + brand;
  const url = productQueryUrl(product.slug);
  const imagePath = product.images && product.images[0] ? String(product.images[0]) : "";
  const imageAbs = imagePath ? PUBLIC_ORIGIN + "/" + imagePath.replace(/^\//, "") : DEFAULT_OG_IMAGE;
  const area = areaForPublishedProduct(product, areas);
  const areaHref = area && (area.slug || area.id) ? "../../" + (area.slug || area.id) + "/" : "../../";
  const areaName = area && area.name ? area.name : "Categoria";
  const priceText = hasFixedProductPrice(product) ? formatProductBRL(product.price) : "";
  const alt = name ? name + " da Jana Abreu Confeitaria" : "Produto da Jana Abreu Confeitaria";
  const jsonLd = buildProductJsonLd(product, brand);
  let html = String(template || "").replace(/(\s(?:href|src|content|data-root)=")\.\.\//g, "$1../../");
  html = html.replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + htmlEscape(desc) + '">');
  html = html.replace(/<title>[^<]*<\/title>/, "<title>" + htmlEscape(title) + "</title>");
  html = html.replace(/<link rel="canonical" href="[^"]*">/, '<link rel="canonical" href="' + htmlEscape(url) + '">');
  html = html.replace(/<meta property="og:title" content="[^"]*">/, '<meta property="og:title" content="' + htmlEscape(title) + '">');
  html = html.replace(/<meta property="og:description" content="[^"]*">/, '<meta property="og:description" content="' + htmlEscape(desc) + '">');
  html = html.replace(/<meta property="og:url" content="[^"]*">/, '<meta property="og:url" content="' + htmlEscape(url) + '">');
  html = html.replace(/<meta property="og:image" content="[^"]*">/, '<meta property="og:image" content="' + htmlEscape(imageAbs) + '">');
  html = html.replace(/<body data-page="product" data-root="[^"]*">/, '<body data-page="product" data-root="../../" data-product-slug="' + htmlEscape(product.slug) + '">');
  html = html.replace(
    /<a data-bind="product-category-link" href="[^"]*"><span data-bind="product-category">[^<]*<\/span><\/a>/g,
    '<a data-bind="product-category-link" href="' + htmlEscape(areaHref) + '"><span data-bind="product-category">' + htmlEscape(areaName) + "</span></a>"
  );
  html = html.replace(/<h1 data-bind="product-name">[^<]*<\/h1>/, '<h1 data-bind="product-name">' + htmlEscape(name) + "</h1>");
  if (priceText) {
    html = html.replace(/<p class="modal__price" data-bind="product-price"><\/p>/, '<p class="modal__price" data-bind="product-price">' + htmlEscape(priceText) + "</p>");
  }
  html = html.replace(/<p data-bind="product-description"><\/p>/, '<p data-bind="product-description">' + htmlEscape(desc) + "</p>");
  if (imagePath) {
    html = html.replace(
      /<img data-bind="product-image" alt="[^"]*" width="800" height="800" draggable="false">/,
      '<img data-bind="product-image" src="../../' + htmlEscape(imagePath) + '" alt="' + htmlEscape(alt) + '" width="800" height="800" draggable="false">'
    );
  }
  if (!html.includes('id="jsonld-product"')) {
    html = html.replace("</head>", '  <script type="application/ld+json" id="jsonld-product">' + JSON.stringify(jsonLd) + "</script>\n</head>");
  }
  return html;
}

function sitemapTodayYmd(now) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now || new Date());
  const map = {};
  parts.forEach((part) => { map[part.type] = part.value; });
  return map.year + "-" + map.month + "-" + map.day;
}

function sitemapAreaActive(area, site, now) {
  if (!area || area.enabled === false) return false;
  const seasonal = area.id === "natal" || area.slug === "natal" || area.seasonal === true;
  if (!seasonal) return true;
  const rule = area.ativacao;
  if (rule && typeof rule === "object") {
    if (rule.modo === "ligado") return true;
    if (rule.modo === "datas") {
      const today = sitemapTodayYmd(now);
      return !!(rule.inicio && rule.fim) && today >= rule.inicio && today <= rule.fim;
    }
    return false;
  }
  if (area.id === "natal" || area.slug === "natal") return !!(site && site.natal && site.natal.enabled === true);
  return false;
}

function buildPublishedSitemap(areas, site, products, now) {
  const urls = [PUBLIC_ORIGIN + "/", PUBLIC_ORIGIN + "/sobre-nos/", PUBLIC_ORIGIN + "/perguntas-frequentes/", PUBLIC_ORIGIN + "/politica-de-cancelamento/"];
  (areas || []).filter((area) => sitemapAreaActive(area, site, now)).forEach((area) => {
    const slug = area.slug || area.id;
    if (slug) urls.push(PUBLIC_ORIGIN + "/" + slug + "/");
  });
  (products || [])
    .filter((product) => product && product.active !== false && product.slug)
    .slice()
    .sort((a, b) => String(a.slug).localeCompare(String(b.slug), "pt-BR"))
    .forEach((product) => urls.push(productQueryUrl(product.slug)));
  const unique = [];
  const seen = new Set();
  urls.forEach((url) => {
    if (seen.has(url)) return;
    seen.add(url);
    unique.push(url);
  });
  const body = unique.map((url) => "  <url>\n    <loc>" + xmlEscapeSitemap(url) + "</loc>\n  </url>").join("\n");
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + body + "\n</urlset>\n";
}

function xmlEscapeSitemap(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function readRepoPathText(env, path) {
  const cfg = ghConfig(env);
  const data = await ghOk(
    env,
    "GET",
    repoPath(env) + "/contents/" + path + "?ref=" + encodeURIComponent(cfg.branch),
    undefined,
    "ler o site"
  );
  return new TextDecoder().decode(b64ToBytes(String(data.content || "").replace(/\s+/g, "")));
}

async function listProductPageSlugs(env, head) {
  const tree = await ghOk(env, "GET", repoPath(env) + "/git/trees/" + head.treeSha, undefined, "ler o site");
  const dir = (tree.tree || []).find((e) => e.path === "produto" && e.type === "tree");
  if (!dir) return [];
  const inner = await ghOk(env, "GET", repoPath(env) + "/git/trees/" + dir.sha, undefined, "ler o site");
  return (inner.tree || []).filter((e) => e.type === "tree" && ID_RE.test(e.path)).map((e) => e.path);
}

async function publishedProductExtras(env, head, arquivos) {
  if (!arquivos["data/products.json"]) return [];
  const products = arquivos["data/products.json"];
  let areas = arquivos["data/areas.json"];
  let site = arquivos["data/site.json"];
  if (!areas && head.shas["data/areas.json"]) {
    areas = JSON.parse(await readBlobText(env, head.shas["data/areas.json"]));
  }
  if (!site && head.shas["data/site.json"]) {
    site = JSON.parse(await readBlobText(env, head.shas["data/site.json"]));
    if (arquivos["data/site.json"]) {
      site = Object.assign({}, arquivos["data/site.json"], { central: site.central, colors: site.colors });
    }
  }
  const template = await readRepoPathText(env, "produto/index.html");
  const extras = [];
  const keep = new Set();
  (Array.isArray(products) ? products : []).forEach((product) => {
    const slug = product && product.slug;
    if (!product || product.active === false || !ID_RE.test(String(slug || ""))) return;
    keep.add(slug);
    extras.push({
      path: "produto/" + slug + "/index.html",
      mode: "100644",
      type: "blob",
      content: fillProductPageTemplate(template, product, areas || [], site || {}),
    });
  });
  const existing = await listProductPageSlugs(env, head);
  existing.forEach((slug) => {
    if (keep.has(slug)) return;
    extras.push({ path: "produto/" + slug + "/index.html", mode: "100644", type: "blob", sha: null });
  });
  extras.push({
    path: "sitemap.xml",
    mode: "100644",
    type: "blob",
    content: buildPublishedSitemap(areas || [], site || {}, products, new Date()),
  });
  return extras;
}


function normalizePublishedFaq(data) {
  const list = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
  const out = [];
  const seen = new Set();
  list.forEach((item, i) => {
    if (!item) return;
    const question = String(item.question || "").trim();
    const answer = String(item.answer || "").trim();
    if (!question || !answer) return;
    let id = String(item.id || "").trim();
    if (!ID_RE.test(id) || seen.has(id)) {
      let n = i + 1;
      id = "faq-" + n;
      while (seen.has(id)) {
        n += 1;
        id = "faq-" + n;
      }
    }
    seen.add(id);
    out.push({ id: id, question: question, answer: answer });
  });
  return out;
}

function fillFaqPageTemplate(template, items) {
  const list = normalizePublishedFaq(items);
  const details = list
    .map((item) => "      <details>\n        <summary>" + htmlEscape(item.question) + "</summary>\n        <p>" + htmlEscape(item.answer) + "</p>\n      </details>")
    .join("\n");
  const ld = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: list.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: { "@type": "Answer", text: item.answer },
    })),
  };
  let html = String(template || "");
  if (html.includes('data-bind="faq-list"')) {
    html = html.replace(/(<div data-bind="faq-list">)([\s\S]*?)(<\/div>)/, "$1\n" + details + "\n      $3");
  }
  const ldBlock = '<script type="application/ld+json" id="jsonld-faq">\n  ' + JSON.stringify(ld, null, 2).replace(/\n/g, "\n  ") + "\n  </script>";
  if (html.includes('id="jsonld-faq"')) {
    html = html.replace(/<script type="application\/ld\+json" id="jsonld-faq">[\s\S]*?<\/script>/, ldBlock);
  } else {
    html = html.replace("</head>", "  " + ldBlock + "\n</head>");
  }
  return html;
}

async function publishedFaqExtras(env, head, arquivos) {
  if (!arquivos["data/faq.json"]) return [];
  const extras = [];
  try {
    const template = await readRepoPathText(env, "perguntas-frequentes/index.html");
    extras.push({
      path: "perguntas-frequentes/index.html",
      mode: "100644",
      type: "blob",
      content: fillFaqPageTemplate(template, arquivos["data/faq.json"]),
    });
  } catch (err) {
    bad("não encontrei a página de perguntas frequentes no site para atualizar o HTML");
  }
  let products = arquivos["data/products.json"];
  let areas = arquivos["data/areas.json"];
  let site = arquivos["data/site.json"];
  if (!products && head.shas["data/products.json"]) products = JSON.parse(await readBlobText(env, head.shas["data/products.json"]));
  if (!areas && head.shas["data/areas.json"]) areas = JSON.parse(await readBlobText(env, head.shas["data/areas.json"]));
  if (!site && head.shas["data/site.json"]) site = JSON.parse(await readBlobText(env, head.shas["data/site.json"]));
  extras.push({
    path: "sitemap.xml",
    mode: "100644",
    type: "blob",
    content: buildPublishedSitemap(areas || [], site || {}, products || [], new Date()),
  });
  return extras;
}


/* ---- rotas ---- */

async function adminContentGet(env, request) {
  const cfg = ghConfig(env);
  if (!contentConfigured(env)) {
    return json(env, request, { ok: true, configurado: false, motivo: "falta_token", branch: cfg.branch });
  }
  const head = await headState(env);
  const arquivos = {};
  await Promise.all(
    CONTENT_READ.map(async (path) => {
      const sha = head.shas[path] || null;
      if (!sha) {
        arquivos[path] = { sha: null, data: null };
        return;
      }
      const text = await readBlobText(env, sha);
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (e) {
        data = null;
      }
      arquivos[path] = { sha, data };
    })
  );
  return json(env, request, { ok: true, configurado: true, head: head.commitSha, branch: cfg.branch, arquivos });
}

async function adminContentPublish(env, request) {
  if (!contentConfigured(env)) throw new HttpError(503, "falta configurar a publicação (chave do GitHub)");
  const body = await readJson(request, MAX_CONTENT_BODY);
  const arquivos = isObj(body.arquivos) ? body.arquivos : {};
  const bases = isObj(body.bases) ? body.bases : {};
  const paths = Object.keys(arquivos);
  for (const p of paths) {
    if (!CONTENT_WRITE.includes(p)) bad("arquivo não permitido: " + p);
    VALIDATORS[p](arquivos[p]);
  }
  const rawImages = Array.isArray(body.imagens) ? body.imagens : [];
  if (rawImages.length > MAX_IMAGES) bad("fotos demais de uma vez (máximo " + MAX_IMAGES + ")");
  const images = rawImages.map((img) => {
    const path = String((img && img.path) || "");
    if (!IMAGE_PATH_RE.test(path)) bad("nome de foto inválido");
    let bytes;
    try {
      bytes = b64ToBytes(String(img.base64 || ""));
    } catch (e) {
      bad("foto corrompida");
    }
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) bad("foto grande demais (máximo 1,6 MB depois de reduzida)");
    const kind = imageKind(bytes);
    if (!kind || !path.endsWith("." + kind)) bad("a foto precisa ser WebP ou JPG");
    return { path, b64: bytesToB64(bytes) };
  });
  if (!paths.length && !images.length) bad("nada para salvar");
  const resumo = str(body.resumo, 140).replace(/\s+/g, " ") || "alterações no site";
  const base = repoPath(env);
  const cfg = ghConfig(env);

  const imageShas = [];
  for (const img of images) {
    const blob = await ghOk(env, "POST", base + "/git/blobs", { content: img.b64, encoding: "base64" }, "gravar as fotos");
    imageShas.push({ path: img.path, sha: blob.sha });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await headState(env);
    const conflitos = paths.filter((p) => (bases[p] || null) !== (head.shas[p] || null));
    if (conflitos.length) {
      return json(
        env,
        request,
        { ok: false, error: "conflito", mensagem: "Outra alteração foi salva antes desta. Recarregue para ver a versão mais nova.", arquivos: conflitos },
        409
      );
    }
    const texts = {};
    for (const p of paths) {
      let data = arquivos[p];
      if (p === "data/site.json" && head.shas[p]) {
        // o editor não mexe na ligação com o Worker de pedidos
        const current = JSON.parse(await readBlobText(env, head.shas[p]));
        data = Object.assign({}, data, { central: current.central, colors: current.colors });
      }
      texts[p] = JSON.stringify(data, null, 2) + "\n";
    }
    const extraPages = [];
    if (arquivos["data/areas.json"]) {
      for (const area of arquivos["data/areas.json"]) {
        const slug = String((area && area.slug) || "");
        if (!ID_RE.test(slug) || isReservedAreaSlug(slug)) continue;
        extraPages.push({ path: slug + "/index.html", mode: "100644", type: "blob", content: areaPageHtml(slug, area.name) });
      }
    }
    const productExtras = await publishedProductExtras(env, head, arquivos);
    extraPages.push.apply(extraPages, productExtras);
    const faqExtras = await publishedFaqExtras(env, head, arquivos);
    extraPages.push.apply(extraPages, faqExtras);
    const tree = paths
      .map((p) => ({ path: p, mode: "100644", type: "blob", content: texts[p] }))
      .concat(imageShas.map((i) => ({ path: i.path, mode: "100644", type: "blob", sha: i.sha })))
      .concat(extraPages);
    const newTree = await ghOk(env, "POST", base + "/git/trees", { base_tree: head.treeSha, tree }, "gravar as alterações");
    const commit = await ghOk(
      env,
      "POST",
      base + "/git/commits",
      { message: COMMIT_PREFIX + resumo, tree: newTree.sha, parents: [head.commitSha] },
      "gravar as alterações"
    );
    const upd = await gh(env, "PATCH", base + "/git/refs/heads/" + encodeURIComponent(cfg.branch), { sha: commit.sha, force: false });
    if (!upd.ok) {
      if ((upd.status === 422 || upd.status === 409) && attempt === 0) continue; // alguém publicou no meio; tenta de novo
      throw ghFail(upd, "publicar");
    }
    const shas = {};
    for (const p of paths) shas[p] = await gitBlobSha(new TextEncoder().encode(texts[p]));
    catalogCache = null;
    return json(env, request, { ok: true, commit: commit.sha, shas, imagens: imageShas.map((i) => i.path) });
  }
  throw new HttpError(409, "o site mudou enquanto salvava; tente de novo");
}

async function adminContentHistory(env, request) {
  if (!contentConfigured(env)) return json(env, request, { ok: true, configurado: false, alteracoes: [] });
  const cfg = ghConfig(env);
  const list = await ghOk(
    env,
    "GET",
    repoPath(env) + "/commits?sha=" + encodeURIComponent(cfg.branch) + "&per_page=40",
    undefined,
    "ler o histórico"
  );
  const alteracoes = (Array.isArray(list) ? list : [])
    .filter((c) => c && c.commit && String(c.commit.message || "").startsWith(COMMIT_PREFIX))
    .slice(0, 25)
    .map((c) => ({
      sha: c.sha,
      resumo: String(c.commit.message).slice(COMMIT_PREFIX.length).split("\n")[0],
      data: (c.commit.committer && c.commit.committer.date) || (c.commit.author && c.commit.author.date) || "",
    }));
  return json(env, request, { ok: true, configurado: true, alteracoes });
}

async function adminContentUndo(env, request) {
  if (!contentConfigured(env)) throw new HttpError(503, "falta configurar a publicação (chave do GitHub)");
  const body = await readJson(request, 2048);
  const sha = String(body.sha || "");
  if (!/^[0-9a-f]{40}$/.test(sha)) bad("alteração inválida");
  const base = repoPath(env);
  const cfg = ghConfig(env);
  const c = await ghOk(env, "GET", base + "/commits/" + sha, undefined, "ler o histórico");
  const message = String((c.commit && c.commit.message) || "");
  if (!message.startsWith(COMMIT_PREFIX)) bad("só dá para desfazer alterações feitas pelo editor");
  if (!Array.isArray(c.parents) || c.parents.length !== 1) bad("esta alteração não pode ser desfeita aqui");
  const parent = c.parents[0].sha;
  const files = Array.isArray(c.files) ? c.files : [];
  const head = await headState(env);
  const cmp = await ghOk(env, "GET", base + "/compare/" + sha + "..." + head.commitSha, undefined, "ler o histórico");
  if (!["ahead", "identical"].includes(cmp.status)) bad("esta alteração não está mais no site");
  const tree = [];
  for (const f of files) {
    const p = String(f.filename || "");
    if (CONTENT_WRITE.includes(p)) {
      if ((head.shas[p] || null) !== (f.status === "removed" ? null : f.sha)) {
        return json(
          env,
          request,
          { ok: false, error: "conflito", mensagem: "Depois desta houve outra alteração nos mesmos dados. Desfaça primeiro a mais recente." },
          409
        );
      }
      if (f.status === "added") {
        tree.push({ path: p, mode: "100644", type: "blob", sha: null });
      } else {
        const old = await ghOk(env, "GET", base + "/contents/" + p + "?ref=" + parent, undefined, "ler o histórico");
        tree.push({ path: p, mode: "100644", type: "blob", sha: old.sha });
      }
    } else if (IMAGE_PATH_RE.test(p)) {
      if (f.status === "added") tree.push({ path: p, mode: "100644", type: "blob", sha: null });
    } else if (isEditorGeneratedPath(p)) {
      if (f.status === "added") {
        tree.push({ path: p, mode: "100644", type: "blob", sha: null });
      } else {
        const old = await ghOk(env, "GET", base + "/contents/" + p + "?ref=" + parent, undefined, "ler o histórico");
        tree.push({ path: p, mode: "100644", type: "blob", sha: old.sha });
      }
    } else {
      bad("esta alteração mexeu em arquivos que o editor não controla");
    }
  }
  if (!tree.length) bad("nada para desfazer");
  const newTree = await ghOk(env, "POST", base + "/git/trees", { base_tree: head.treeSha, tree }, "desfazer");
  const resumo = message.slice(COMMIT_PREFIX.length).split("\n")[0];
  const commit = await ghOk(
    env,
    "POST",
    base + "/git/commits",
    { message: COMMIT_PREFIX + "desfeito — " + resumo, tree: newTree.sha, parents: [head.commitSha] },
    "desfazer"
  );
  const upd = await gh(env, "PATCH", base + "/git/refs/heads/" + encodeURIComponent(cfg.branch), { sha: commit.sha, force: false });
  if (!upd.ok) throw upd.status === 422 ? new HttpError(409, "o site mudou agora mesmo; tente de novo") : ghFail(upd, "desfazer");
  catalogCache = null;
  return json(env, request, { ok: true, commit: commit.sha });
}

async function adminContentPublication(env, request, url) {
  const commit = String(url.searchParams.get("commit") || "");
  if (!contentConfigured(env)) return json(env, request, { ok: true, estado: "desconhecido" });
  const r = await gh(env, "GET", repoPath(env) + "/pages/builds/latest");
  if (!r.ok || !r.data) return json(env, request, { ok: true, estado: "desconhecido" });
  const build = r.data;
  let estado = "publicando";
  if (build.commit === commit) {
    estado = build.status === "built" ? "no_ar" : build.status === "errored" ? "erro" : "publicando";
  }
  return json(env, request, { ok: true, estado, build: { status: build.status, commit: build.commit } });
}


/* ---------------- imagens de personalização ---------------- */

const MAX_PERSONALIZATION_BYTES = 1200000;
const MAX_IMAGES_PER_ORDER = 8;

function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 8) return "";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  return "";
}

function safeImageName(name, mime) {
  const raw = String(name || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/[^\w.\-() ]+/g, "")
    .slice(0, 80);
  const ext = mime === "image/png" ? ".png" : ".jpg";
  const base = raw.replace(/\.(jpe?g|png)$/i, "") || "personalizacao";
  return base.slice(0, 70) + ext;
}

async function orderImagesTableReady(env) {
  try {
    await env.DB.prepare("SELECT 1 FROM order_images LIMIT 1").first();
    return true;
  } catch (err) {
    return false;
  }
}

async function personalizacaoInfo(env, request) {
  const ready = await orderImagesTableReady(env);
  if (!ready) throw new HttpError(503, "imagens de personalização indisponíveis");
  return json(env, request, {
    ok: true,
    maxBytes: 1000000,
    maxSide: 2000,
    types: ["image/jpeg", "image/png"],
    storage: env.IMAGENS ? "r2" : "d1",
  });
}

function imageMeta(row) {
  return {
    id: row.id,
    itemId: row.item_id || "",
    itemName: row.item_name || "",
    itemFlavor: row.item_flavor || "",
    filename: row.filename || "",
    mime: row.mime,
    size: row.size,
    createdAt: row.created_at,
  };
}

async function listOrderImages(env, nsu) {
  if (!(await orderImagesTableReady(env))) return [];
  const { results } = await env.DB.prepare(
    "SELECT id, order_nsu, item_id, item_name, item_flavor, filename, mime, size, storage, created_at FROM order_images WHERE order_nsu = ? ORDER BY created_at"
  )
    .bind(nsu)
    .all();
  return (results || []).map(imageMeta);
}

async function attachImagesToOrders(env, orders) {
  if (!orders.length || !(await orderImagesTableReady(env))) {
    orders.forEach((o) => {
      if (!o.imagens) o.imagens = [];
    });
    return orders;
  }
  const nsUS = orders.map((o) => o.orderNsu || o.id).filter(Boolean);
  if (!nsUS.length) return orders;
  // D1 has a variable bind limit; chunk in groups of 80.
  const all = [];
  for (let i = 0; i < nsUS.length; i += 80) {
    const chunk = nsUS.slice(i, i + 80);
    const placeholders = chunk.map(() => "?").join(",");
    const { results } = await env.DB.prepare(
      "SELECT id, order_nsu, item_id, item_name, item_flavor, filename, mime, size, storage, created_at FROM order_images WHERE order_nsu IN (" +
        placeholders +
        ") ORDER BY created_at"
    )
      .bind(...chunk)
      .all();
    all.push(...(results || []));
  }
  const byNsu = new Map();
  all.forEach((row) => {
    const list = byNsu.get(row.order_nsu) || [];
    list.push(imageMeta(row));
    byNsu.set(row.order_nsu, list);
  });
  orders.forEach((o) => {
    o.imagens = byNsu.get(o.orderNsu || o.id) || [];
  });
  return orders;
}

async function addOrderImage(env, request, nsu) {
  if (!NSU_RE.test(nsu)) throw new HttpError(404, "pedido não encontrado");
  if (!(await orderImagesTableReady(env))) throw new HttpError(503, "imagens de personalização indisponíveis");
  const row = await getOrderRow(env, nsu);
  const token = str(request.headers.get("X-Order-Token"), 100);
  if (!row || !token || !safeEqual(row.token_hash, await sha256(token))) {
    throw new HttpError(404, "pedido não encontrado");
  }
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM order_images WHERE order_nsu = ?").bind(nsu).first();
  if (countRow && Number(countRow.n) >= MAX_IMAGES_PER_ORDER) throw new HttpError(400, "limite de imagens neste pedido");
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_PERSONALIZATION_BYTES) throw new HttpError(413, "imagem grande demais (máximo 1 MB)");
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length > MAX_PERSONALIZATION_BYTES) throw new HttpError(413, "imagem grande demais (máximo 1 MB)");
  if (buf.length < 24) throw new HttpError(400, "imagem inválida");
  const mime = sniffImageMime(buf);
  if (mime !== "image/jpeg" && mime !== "image/png") throw new HttpError(400, "envie uma imagem JPG ou PNG");
  const itemKey = str(request.headers.get("X-Item-Key"), 180);
  const filename = safeImageName(request.headers.get("X-File-Name"), mime);
  let itemName = "";
  let itemFlavor = "";
  let itemId = itemKey;
  try {
    const items = JSON.parse(row.items_json || "[]");
    const found = items.find((it, i) => String(it.id || "") + "::" + String(it.flavor || "") === itemKey || String(i) === itemKey);
    if (found) {
      itemName = str(found.name, 160);
      itemFlavor = str(found.flavor, 120);
      itemId = itemKey || str(found.id, 120);
    }
  } catch (err) {}
  if (itemKey) {
    const prev = await env.DB.prepare("SELECT id, storage, r2_key FROM order_images WHERE order_nsu = ? AND item_id = ?")
      .bind(nsu, itemId)
      .first();
    if (prev) {
      if (prev.storage === "r2" && prev.r2_key && env.IMAGENS) {
        try { await env.IMAGENS.delete(prev.r2_key); } catch (err) {}
      }
      await env.DB.prepare("DELETE FROM order_images WHERE id = ?").bind(prev.id).run();
    }
  }
  const id = "img-" + randomToken(10);
  const t = nowIso();
  let storage = "d1";
  let r2Key = null;
  if (env.IMAGENS) {
    r2Key = "pedidos/" + nsu + "/" + id + (mime === "image/png" ? ".png" : ".jpg");
    await env.IMAGENS.put(r2Key, buf, { httpMetadata: { contentType: mime } });
    storage = "r2";
  }
  await env.DB.prepare(
    `INSERT INTO order_images (id, order_nsu, item_id, item_name, item_flavor, filename, mime, size, storage, r2_key, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, nsu, itemId, itemName, itemFlavor, filename, mime, buf.length, storage, r2Key, storage === "d1" ? buf : null, t)
    .run();
  return json(env, request, { ok: true, id, mime, size: buf.length, filename }, 201);
}

async function adminGetOrderImage(env, request, nsu, id, url) {
  if (!(await orderImagesTableReady(env))) throw new HttpError(404, "imagem não encontrada");
  const row = await env.DB.prepare("SELECT * FROM order_images WHERE id = ? AND order_nsu = ?").bind(id, nsu).first();
  if (!row) throw new HttpError(404, "imagem não encontrada");
  let bytes = row.data;
  if (row.storage === "r2") {
    if (!env.IMAGENS || !row.r2_key) throw new HttpError(404, "imagem não encontrada");
    const obj = await env.IMAGENS.get(row.r2_key);
    if (!obj) throw new HttpError(404, "imagem não encontrada");
    bytes = await obj.arrayBuffer();
  }
  if (!bytes) throw new HttpError(404, "imagem não encontrada");
  const download = url.searchParams.get("download") === "1";
  const headers = Object.assign(
    {
      "Content-Type": row.mime || "application/octet-stream",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
    corsHeaders(env, request)
  );
  if (download) {
    headers["Content-Disposition"] = 'attachment; filename="' + safeImageName(row.filename, row.mime) + '"';
  } else {
    headers["Content-Disposition"] = 'inline; filename="' + safeImageName(row.filename, row.mime) + '"';
  }
  return new Response(bytes, { status: 200, headers });
}

/* ---------------- roteador ---------------- */

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  const origin = request.headers.get("Origin");

  if (method === "OPTIONS") {
    return new Response(null, { status: originAllowed(env, origin) ? 204 : 403, headers: corsHeaders(env, request) });
  }

  if (path === "/" && method === "GET") {
    return json(env, request, { ok: true, service: "jana-pedidos" });
  }

  if (path === "/personalizacao" && method === "GET") {
    return personalizacaoInfo(env, request);
  }

  if (path === "/webhook/infinitepay" && method === "POST") {
    return webhook(env, request, ctx);
  }

  // Demais POST/PATCH/DELETE só de origens do site (navegador). Requisições sem Origin
  // (curl/servidor) só nas rotas admin, que exigem token.
  if (method !== "GET" && origin && !originAllowed(env, origin)) {
    throw new HttpError(403, "origem não permitida");
  }

  if (path === "/pedidos" && method === "POST") {
    if (!originAllowed(env, origin)) throw new HttpError(403, "origem não permitida");
    return createOrder(env, request);
  }

  let m = path.match(/^\/pedidos\/([A-Z0-9-]{6,40})\/status$/);
  if (m && method === "GET") return orderStatus(env, request, m[1], url);

  m = path.match(/^\/pedidos\/([A-Z0-9-]{6,40})\/pix-pago$/);
  if (m && method === "POST") {
    if (!originAllowed(env, origin)) throw new HttpError(403, "origem não permitida");
    return declarePix(env, request, m[1]);
  }

  m = path.match(/^\/pedidos\/([A-Z0-9-]{6,40})\/imagens$/);
  if (m && method === "POST") {
    if (!originAllowed(env, origin)) throw new HttpError(403, "origem não permitida");
    return addOrderImage(env, request, m[1]);
  }

  if (path === "/admin/login" && method === "POST") return adminLogin(env, request);

  if (path.startsWith("/admin/")) {
    await requireAdmin(env, request);
    if (path === "/admin/sessao" && method === "GET") return json(env, request, { ok: true });
    if (path === "/admin/pedidos" && method === "GET") return adminListOrders(env, request, url);
    if (path === "/admin/importar" && method === "POST") return adminImport(env, request);
    if (path === "/admin/webhooks" && method === "GET") return adminWebhookLog(env, request);
    if (path === "/admin/clientes" && method === "GET") return adminListClients(env, request);
    if (path === "/admin/conteudo" && method === "GET") return adminContentGet(env, request);
    if (path === "/admin/conteudo/publicar" && method === "POST") return adminContentPublish(env, request);
    if (path === "/admin/conteudo/historico" && method === "GET") return adminContentHistory(env, request);
    if (path === "/admin/conteudo/desfazer" && method === "POST") return adminContentUndo(env, request);
    if (path === "/admin/conteudo/publicacao" && method === "GET") return adminContentPublication(env, request, url);
    m = path.match(/^\/admin\/pedidos\/([A-Za-z0-9-]{4,60})$/);
    if (m && method === "PATCH") return adminPatchOrder(env, request, m[1]);
    if (m && method === "DELETE") return adminDeleteOrder(env, request, m[1]);
    m = path.match(/^\/admin\/pedidos\/([A-Za-z0-9-]{4,60})\/verificar$/);
    if (m && method === "POST") return adminVerify(env, request, m[1]);
    m = path.match(/^\/admin\/pedidos\/([A-Za-z0-9-]{4,60})\/imagens\/([A-Za-z0-9_-]{4,80})$/);
    if (m && method === "GET") return adminGetOrderImage(env, request, m[1], m[2], url);
    m = path.match(/^\/admin\/clientes\/([A-Za-z0-9_-]{4,60})$/);
    if (m && method === "PATCH") return adminPatchClient(env, request, m[1]);
    if (m && method === "DELETE") return adminDeleteClient(env, request, m[1]);
  }

  throw new HttpError(404, "rota não encontrada");
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error("erro interno", err && err.stack ? err.stack : String(err));
      return json(env, request, { ok: false, error: status === 500 ? "erro interno" : err.message }, status);
    }
  },
};

export const _test = { ORDER_NUMBER_BASE, orderNumberOf, ipCustomer, resolveTaxa, fixedPrice, cleanItems, generateNsu, NSU_RE, validRedirect, VALIDATORS, gitBlobSha, imageKind, sniffImageMime, safeImageName, desiredDateUnavailability, firstAvailableDesiredDate, unavailableDateMessage };
