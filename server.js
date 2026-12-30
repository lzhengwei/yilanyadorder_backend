import express from "express";
import cors from "cors";
import pg from "pg";
import crypto from "crypto";

const app = express();

// CORS:ALLOWED_ORIGINS 例如 "https://你的網站網址"(多個以逗號分隔);未設定時暫時放行全部
const ALLOWED = (process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
if (ALLOWED.length === 0) console.warn("⚠️ 未設定 ALLOWED_ORIGINS,目前允許所有來源");
app.use(cors({
  origin: (origin, cb) => (!origin || ALLOWED.length === 0 || ALLOWED.includes(origin)) ? cb(null, true) : cb(new Error("CORS")),
  methods: ["GET", "POST", "PUT"],
  allowedHeaders: ["Content-Type", "x-admin-token"],
}));
app.use(express.json({ limit: "50kb" }));

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// ===== 工具 =====
class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const wrap = fn => (req, res, next) => fn(req, res).catch(next);
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const digitsOf = v => String(v || "").replace(/\D/g, "");
const PHONE_SQL = "regexp_replace(o.buyer_phone, '[^0-9]', '', 'g')";   // 比對時忽略 - 空白 ( )
const likeEscape = s => s.replace(/[\\%_]/g, "\\$&");

// 管理者驗證:Render 環境變數 ADMIN_TOKEN;未設定時一律視為非管理者
function isAdmin(req) {
  const t = process.env.ADMIN_TOKEN;
  if (!t) return false;
  const a = Buffer.from(req.get("x-admin-token") || ""), b = Buffer.from(t);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const requireAdmin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ message: "未授權" }));

// ===== 訂單編號:使用資料庫序列,只增不減,取消訂單後編號也不會被重複使用 =====
async function ensureOrderSequence() {
  await pool.query("CREATE SEQUENCE IF NOT EXISTS order_id_seq START 10000");
  const { rows: [mx] } = await pool.query("SELECT MAX(order_id) AS m FROM orders");
  const { rows: [s] } = await pool.query("SELECT last_value, is_called FROM order_id_seq");
  const issued = Number(s.last_value) - (s.is_called ? 0 : 1);          // 序列已發出的最大編號
  if (mx.m !== null && Number(mx.m) > issued) {
    await pool.query("SELECT setval('order_id_seq', $1, true)", [Number(mx.m)]);   // 對齊既有訂單
  }
}

app.get("/api/health", (req, res) => res.json({ ok: true }));

app.get("/api/products", wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT id, name, price, stock FROM products ORDER BY id ASC");
  res.json(rows);
}));

// ===== 建立訂單 =====
app.post("/api/order", wrap(async (req, res) => {
  const b = req.body || {};
  const buyer_name = str(b.buyer_name, 50);
  const buyer_phone = str(b.buyer_phone, 20);
  const buyer_line = str(b.buyer_line, 50);
  if (!buyer_name || !buyer_line) throw new UserError("請完整填寫購買者資料");
  const pd = digitsOf(buyer_phone);
  if (!buyer_phone) throw new UserError("請填寫聯絡電話");

  const delivery_method = b.delivery_method;
  if (!["pickup", "shipping"].includes(delivery_method)) throw new UserError("缺少或不正確的取貨方式");
  const pickup_time = str(b.pickup_time, 100) || null;
  const receiver_name = str(b.receiver_name, 50) || null;
  const receiver_phone = str(b.receiver_phone, 20) || null;
  const receiver_address = str(b.receiver_address, 200) || null;
  if (delivery_method === "shipping" && !(receiver_name && receiver_phone && receiver_address))
    throw new UserError("請完整填寫郵寄資訊");

  // 商品:驗證格式;同一商品出現多次時合併數量
  if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 60) throw new UserError("訂單沒有商品");
  const merged = new Map();
  for (const it of b.items) {
    const id = Number(it?.id), qty = Number(it?.qty);
    if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 99) throw new UserError("商品資料不正確");
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  const lines = [...merged].sort((a, c) => a[0] - c[0]);   // 固定順序,避免多筆訂單互相卡死

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // ① 先扣庫存:條件式 UPDATE 同時檢查與扣除,庫存不足就 0 筆更新 → 整筆回復,不會超賣
    for (const [id, qty] of lines) {
      const r = await client.query("UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1", [qty, id]);
      if (r.rowCount === 0) {
        const p = await client.query("SELECT name, stock FROM products WHERE id = $1", [id]);
        if (!p.rows[0]) throw new UserError(`商品 ${id} 不存在`);
        throw new UserError(`商品「${p.rows[0].name}」庫存不足(剩 ${p.rows[0].stock} 件)`);
      }
    }

    // ② 庫存足夠才取訂單編號(失敗的訂單不會浪費編號)
    const { rows: [{ id: orderId }] } = await client.query("SELECT nextval('order_id_seq')::int AS id");

    // ③ 寫入訂單與明細
    await client.query(
      `INSERT INTO orders (order_id, buyer_name, buyer_phone, buyer_line, soap_box_count,
         delivery_method, pickup_time, receiver_name, receiver_phone, receiver_address)
       VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,$9)`,
      [orderId, buyer_name, buyer_phone, buyer_line, delivery_method, pickup_time,
       receiver_name, receiver_phone, receiver_address]
    );
    for (const [id, qty] of lines) {
      await client.query("INSERT INTO order_items (order_id, product_id, quantity) VALUES ($1,$2,$3)", [orderId, id, qty]);
    }

    await client.query("COMMIT");
    res.json({ message: "訂單建立成功", order_id: orderId });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

// ===== 查詢訂單 =====
// 一般買家:phone 必填(至少 8 碼數字,完全相符,忽略 - 與空白);q 選填(訂單編號,或姓名關鍵字)
// 管理者(帶 x-admin-token):q 或 phone 擇一即可,q=% 代表列出全部
app.get("/api/order/search", wrap(async (req, res) => {
  const q = str(req.query.q, 50);
  const phoneRaw = str(req.query.phone, 20);
  const admin = isAdmin(req);
  const conds = [], params = [];
  const add = (sql, v) => { params.push(v); conds.push(sql.replace("?", `$${params.length}`)); };
  const norm = "regexp_replace(o.buyer_phone, '[[:space:]()-]', '', 'g')";
  const contact = String(phoneRaw || "").replace(/[\s()-]/g, "");

  if (admin) {
    if (!q && !contact) throw new UserError("請輸入查詢關鍵字");
    if (contact) add(`${norm} ILIKE ?`, `%${likeEscape(contact)}%`);
  } else {
    if (!contact) throw new UserError("請輸入下單時填寫的聯絡資料");
    add(`${norm} = ?`, contact);
  }
  if (q && !(admin && q === "%")) {
    if (/^\d{1,9}$/.test(q)) add("o.order_id = ?", Number(q));
    else add("o.buyer_name ILIKE ?", `%${likeEscape(q)}%`);
  }

  const sql = `
    SELECT o.created_at, o.order_id, o.buyer_name, o.buyer_phone, o.buyer_line, o.soap_box_count,
           o.delivery_method, o.pickup_time, o.receiver_name, o.receiver_phone, o.receiver_address,
           p.name AS product_name, p.price, oi.quantity
    FROM orders o
    JOIN order_items oi ON o.order_id = oi.order_id
    JOIN products p ON oi.product_id = p.id
    WHERE ${conds.length ? conds.join(" AND ") : "TRUE"}
    ORDER BY o.order_id DESC`;
  const { rows } = await pool.query(sql, params);
  if (rows.length === 0) throw new UserError("查無訂單", 404);
  res.json(rows);
}));

// ===== 留言 =====
app.post("/api/message", wrap(async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 50), phone = str(b.phone, 20), lineid = str(b.lineid, 50), content = str(b.content, 1000);
  if (!name || !phone || !lineid || !content) throw new UserError("請填寫所有欄位");
  const r = await pool.query(
    "INSERT INTO messages (name, phone, lineid, content) VALUES ($1,$2,$3,$4) RETURNING id, created_at",
    [name, phone, lineid, content]);
  res.json({ status: "success", message_id: r.rows[0].id, created_at: r.rows[0].created_at });
}));

app.get("/api/message/all", requireAdmin, wrap(async (req, res) => {
  const r = await pool.query("SELECT id, name, phone, lineid, content, created_at FROM messages ORDER BY created_at DESC");
  res.json(r.rows);
}));

// ===== 取消訂單:還原庫存 → 刪除訂單 =====
// 買家:body 需帶 { phone },須與下單電話相符;管理者:帶 x-admin-token 即可
app.put("/api/order/revert/:order_id", wrap(async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.order_id)) throw new UserError("訂單編號不正確");
  const orderId = Number(req.params.order_id);
  const admin = isAdmin(req);

  // 電話欄當一般文字比對(忽略空格、橫線、括號),規則要和查詢 API 相同
  const norm = "regexp_replace(buyer_phone, '[[:space:]()-]', '', 'g')";
  const contact = String(req.body?.phone || "").replace(/[\s()-]/g, "");
  if (!admin && !contact) throw new UserError("請提供下單時填寫的聯絡資料");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // FOR UPDATE:同一訂單同時被取消兩次時,第二次會等第一次完成,然後查無訂單,不會重複加庫存
    const o = admin
      ? await client.query("SELECT order_id FROM orders WHERE order_id = $1 FOR UPDATE", [orderId])
      : await client.query(
          `SELECT order_id FROM orders WHERE order_id = $1 AND ${norm} = $2 FOR UPDATE`, [orderId, contact]);
    if (o.rowCount === 0) throw new UserError("查無此訂單,或聯絡資料不符", 404);

    const items = await client.query("SELECT product_id, quantity FROM order_items WHERE order_id = $1", [orderId]);
    for (const it of items.rows) {
      await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [it.quantity, it.product_id]);
    }
    await client.query("DELETE FROM orders WHERE order_id = $1", [orderId]);   // order_items 級聯刪除
    await client.query("COMMIT");
    res.json({ message: "訂單已取消並恢復庫存", order_id: orderId });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

// ===== 統一錯誤處理:買家只看到友善訊息,內部錯誤只寫進記錄 =====
app.use((err, req, res, next) => {
  if (err instanceof UserError) return res.status(err.status).json({ message: err.message });
  if (err.status && err.status < 500) return res.status(err.status).json({ message: "請求格式不正確" });
  console.error("❌", err);
  res.status(500).json({ message: "伺服器錯誤,請稍後再試" });
});

app.put("/api/products/:id/stock", requireAdmin, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const { stock, oldStock } = req.body || {};
  if (!Number.isInteger(id) || !Number.isInteger(stock) || stock < 0 || !Number.isInteger(oldStock))
    throw new UserError("庫存數量錯誤");

  const r = await pool.query(
    "UPDATE products SET stock = $1 WHERE id = $2 AND stock = $3 RETURNING id, stock",
    [stock, id, oldStock]);
  if (!r.rows.length)
    return res.status(409).json({ error: "庫存已被更動（可能有新訂單），請確認後再改一次" });

  res.json({ status: "success", ...r.rows[0] });
}));

const PORT = process.env.PORT || 3000;
try {
  await ensureOrderSequence();
} catch (e) {
  console.error("❌ 初始化訂單編號序列失敗", e);
  process.exit(1);
}

app.listen(PORT, () => console.log(`✅ Backend running on port ${PORT}`));