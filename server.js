import express from "express";
import cors from "cors";
import pg from "pg";

const app = express();
app.use(cors());
app.use(express.json());

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

app.get("/api/products", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM products ORDER BY id ASC");
  res.json(rows);
});

app.post("/api/order", async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { 
      buyer_name, buyer_phone, buyer_line,
      delivery_method, pickup_time, soap_box_count,
      receiver_name, receiver_phone, receiver_address,
      items
    } = req.body;

    if (!delivery_method) {
      throw new Error("缺少取貨方式");
    }
    for (const item of items) {
      const { rows } = await client.query("SELECT stock, name FROM products WHERE id=$1", [item.id]);
      const product = rows[0];
      if (!product) throw new Error(`商品 ${item.id} 不存在`);
      if (product.stock < item.qty)
        throw new Error(`商品「${product.name}」庫存不足（剩 ${product.stock} 件）`);
    }

  // === 取得最新的訂單編號 ===
  const { rows: latestRows } = await client.query("SELECT order_id FROM orders ORDER BY order_id DESC LIMIT 1");
  let newOrderId = 10000; // 初始起始值
  if (latestRows.length > 0 && !isNaN(latestRows[0].order_id)) {
    newOrderId = Number(latestRows[0].order_id) + 1;
  }

  // === 新增訂單 ===
  await client.query(
    `
    INSERT INTO orders (
      order_id, buyer_name, buyer_phone, buyer_line,
      soap_box_count, delivery_method, pickup_time,
      receiver_name, receiver_phone, receiver_address
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `,
    [
      newOrderId,
      buyer_name, buyer_phone, buyer_line, soap_box_count,
      delivery_method,
      pickup_time || null,
      receiver_name || null,
      receiver_phone || null,
      receiver_address || null
    ]
  );
  const orderId = newOrderId;

    for (const item of items) {
      await client.query("UPDATE products SET stock = stock - $1 WHERE id = $2", [item.qty, item.id]);
      await client.query(
        "INSERT INTO order_items (order_id, product_id, quantity) VALUES ($1, $2, $3)",
        [orderId, item.id, item.qty]
      );
    }

    await client.query("COMMIT");
    res.json({ message: "訂單建立成功", order_id: orderId });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ message: err.message });
  } finally {
    client.release();
  }
});

// ✅ 查詢訂單：可用 order_id 或 buyer_name

app.get("/api/order/search", async (req, res) => {
  const { q, phone } = req.query;

  if (!q && !phone) {
    return res.status(400).json({
      message: "請輸入訂單編號、姓名或電話"
    });
  }

  let client;

  try {
    client = await pool.connect();

    const baseSelect = `
      SELECT
        o.created_at,
        o.order_id,
        o.buyer_name,
        o.buyer_phone,
        o.buyer_line,
        o.soap_box_count,
        o.delivery_method,
        o.pickup_time,
        o.receiver_name,
        o.receiver_phone,
        o.receiver_address,
        p.name AS product_name,
        p.price,
        oi.quantity
      FROM orders o
      JOIN order_items oi ON o.order_id = oi.order_id
      JOIN products p ON oi.product_id = p.id
    `;

    const conditions = [];
    const params = [];

    // Search by order number or buyer name
    if (q) {
      params.push(q);

      if (/^\d+$/.test(q)) {
        conditions.push(`o.order_id = $${params.length}`);
      } else {
        conditions.push(`o.buyer_name ILIKE $${params.length}`);
        params[params.length - 1] = `%${q}%`;
      }
    }

    // Search by buyer phone
    if (phone) {
      params.push(`%${phone}%`);
      conditions.push(`o.buyer_phone ILIKE $${params.length}`);
    }

    const sql = `
      ${baseSelect}
      WHERE ${conditions.join(" AND ")}
      ORDER BY o.order_id DESC
    `;

    const result = await client.query(sql, params);

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "查無訂單"
      });
    }

    res.json(result.rows);

  } catch (err) {
    console.error("❌ 查詢訂單失敗", err);

    res.status(500).json({
      message: "伺服器錯誤"
    });

  } finally {
    if (client) client.release();
  }
});


app.post("/api/message", async (req, res) => {
  try {
    const { name, phone, lineid, content } = req.body;

    if (!name || !phone || !lineid || !content) {
      return res.status(400).json({ message: "請填寫所有欄位" });
    }

    const result = await pool.query(
      `INSERT INTO messages (name, phone, lineid, content)
       VALUES ($1, $2, $3, $4)
       RETURNING id, created_at`,
      [name, phone, lineid, content]
    );

    return res.json({
      status: "success",
      message_id: result.rows[0].id,
      created_at: result.rows[0].created_at
    });

  } catch (err) {
    console.error("留言寫入失敗：", err);
    return res.status(500).json({ message: "伺服器錯誤，無法寫入留言" });
  }
});

app.get("/api/message/all", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, phone, lineid,content, created_at
      FROM messages
      ORDER BY created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error("讀取留言失敗：", err);
    res.status(500).json({ message: "Server error loading messages" });
  }
});

// === Revert Order ===
// 傳入 order_id → 還原庫存 → 刪除訂單
app.put("/api/order/revert/:order_id", async (req, res) => {
  const { order_id } = req.params;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1️⃣ 檢查訂單是否存在
    const orderCheck = await client.query(
      "SELECT order_id FROM orders WHERE order_id = $1",
      [order_id]
    );

    if (orderCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Order not found" });
    }

    // 2️⃣ 取出所有 order_items 並加回產品庫存
    const items = await client.query(
      `
      SELECT product_id, quantity
      FROM order_items
      WHERE order_id = $1
      `,
      [order_id]
    );

    for (const item of items.rows) {
      await client.query(
        `
        UPDATE products
        SET stock = stock + $1
        WHERE id = $2
        `,
        [item.quantity, item.product_id]
      );
    }

    // 3️⃣ 刪除訂單 → 會自動刪除 order_items (ON DELETE CASCADE)
    await client.query(
      `
      DELETE FROM orders
      WHERE order_id = $1
      `,
      [order_id]
    );

    await client.query("COMMIT");

    res.json({ message: "Order reverted successfully", order_id });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error reverting order:", err);
    res.status(500).json({ message: "Server error", error: err.toString() });
  } finally {
    client.release();
  }
});


const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Backend running on port ${PORT}`));
