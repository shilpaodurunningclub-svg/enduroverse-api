// Deadly Dozen – photo gallery backend.
// Mounted from server.js:  photosApi = require("./photos")({ app, pool, adminPassword, rzp })
//
// Storage: private S3 bucket (HD originals, clean medium, watermarked preview) – every image is
// served through short-lived pre-signed URLs, and the HD / clean files are only signed for paid tokens.
// Face search: AWS Rekognition collection (faces are indexed by tools/photo-ingest).
// Payments: Razorpay (same account as the Mini Challenge), Rs 2,999 per BIB.
//
// Environment variables (Render):
//   AWS_REGION (S3 bucket region, default ap-south-1), REKOGNITION_REGION (default ap-south-1), AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
//   PHOTOS_BUCKET            S3 bucket name
//   REKOGNITION_COLLECTION   default deadly-dozen-28nov-2026
//   PHOTO_PRICE_INR          default 2999
//   PHOTOS_ADMIN_PASSWORD    default = spectator/organiser password
//   PHOTO_TOKEN_SECRET       optional; defaults to a hash of the Razorpay secret
//   FACE_MATCH_THRESHOLD     default 88

const crypto = require("crypto");

module.exports = function mountPhotos({ app, pool, adminPassword, rzp }) {
  const cfg = {
    region: process.env.AWS_REGION || "ap-south-1",            // region of the S3 bucket
    rekRegion: process.env.REKOGNITION_REGION || "ap-south-1", // Rekognition region (Mumbai)
    bucket: process.env.PHOTOS_BUCKET || "",
    collection: process.env.REKOGNITION_COLLECTION || "deadly-dozen-28nov-2026",
    price: parseInt(process.env.PHOTO_PRICE_INR || "2999", 10),
    adminPw: process.env.PHOTOS_ADMIN_PASSWORD || adminPassword,
    threshold: parseFloat(process.env.FACE_MATCH_THRESHOLD || "88"),
    tokenSecret: process.env.PHOTO_TOKEN_SECRET ||
      crypto.createHash("sha256").update("photos|" + (rzp.secret || "dev-secret")).digest("hex"),
  };
  const MAX_RESULTS = 300;
  const TOKEN_TTL_MS = 12 * 3600 * 1000;

  // ---------- schema ----------
  const ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY, hd_key TEXT NOT NULL, med_key TEXT NOT NULL, preview_key TEXT NOT NULL,
      taken_at TIMESTAMPTZ, heat_keys TEXT[] DEFAULT '{}', bibs TEXT[] DEFAULT '{}',
      width INT, height INT, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`CREATE INDEX IF NOT EXISTS photos_heat_idx ON photos USING GIN (heat_keys)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS photos_bibs_idx ON photos USING GIN (bibs)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_paid_bibs (bib TEXT PRIMARY KEY, source TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_orders (
      order_id TEXT PRIMARY KEY, bib TEXT, phone TEXT, amount INT, status TEXT DEFAULT 'created',
      payment_id TEXT, created_at TIMESTAMPTZ DEFAULT now(), paid_at TIMESTAMPTZ)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_coupons (
      code TEXT PRIMARY KEY, max_uses INT DEFAULT 1, used_count INT DEFAULT 0, expires_at TIMESTAMPTZ,
      note TEXT, active BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`ALTER TABLE photo_coupons ADD COLUMN IF NOT EXISTS bib TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_coupon_uses (code TEXT, bib TEXT, used_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (code, bib))`);
  })().catch(e => console.error("photos schema error:", e));

  // ---------- helpers ----------
  const normPhone = v => String(v || "").replace(/\D/g, "").slice(-10);
  const normBib = v => String(v || "").replace(/\s+/g, "").toUpperCase().slice(0, 12);
  const b64u = b => Buffer.from(b).toString("base64url");
  function signToken(payload) {
    const body = b64u(JSON.stringify(Object.assign({ exp: Date.now() + TOKEN_TTL_MS }, payload)));
    const mac = crypto.createHmac("sha256", cfg.tokenSecret).update(body).digest("base64url");
    return body + "." + mac;
  }
  function readToken(t) {
    try {
      const [body, mac] = String(t || "").split(".");
      if (!body || !mac) return null;
      const exp = crypto.createHmac("sha256", cfg.tokenSecret).update(body).digest("base64url");
      const a = Buffer.from(mac), b = Buffer.from(exp);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      return p.exp > Date.now() ? p : null;
    } catch (e) { return null; }
  }
  const tokenFrom = req => {
    const h = req.get("authorization") || "";
    return readToken(h.startsWith("Bearer ") ? h.slice(7) : (req.query.token || ""));
  };
  const needBucket = res => {
    if (!cfg.bucket) { res.status(503).json({ success: false, error: "photos_not_configured" }); return false; }
    return true;
  };
  const isAdmin = req => (req.query.password || (req.body && req.body.password)) === cfg.adminPw;

  const hits = new Map();
  function limited(key, max, windowMs) {
    const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < windowMs);
    arr.push(now); hits.set(key, arr);
    return arr.length > max;
  }

  // lazy AWS clients (so the server still boots when the SDK / keys are not set up yet)
  let _s3, _rek, _presign, _cmds;
  function s3() {
    if (!_s3) {
      const sdk = require("@aws-sdk/client-s3");
      _s3 = new sdk.S3Client({ region: cfg.region });
      _presign = require("@aws-sdk/s3-request-presigner").getSignedUrl;
      _cmds = sdk;
    }
    return _s3;
  }
  function rek() {
    if (!_rek) {
      const sdk = require("@aws-sdk/client-rekognition");
      _rek = { client: new sdk.RekognitionClient({ region: cfg.rekRegion }), sdk };
    }
    return _rek;
  }
  async function sign(key, seconds, extra) {
    s3();
    return _presign(_s3, new _cmds.GetObjectCommand(Object.assign({ Bucket: cfg.bucket, Key: key }, extra || {})), { expiresIn: seconds });
  }

  // ---------- access level ----------
  async function isPaid(bib) {
    const a = await pool.query(`SELECT 1 FROM photo_paid_bibs WHERE bib = $1`, [bib]);
    if (a.rowCount) return "included";
    const b = await pool.query(`SELECT 1 FROM photo_orders WHERE bib = $1 AND status = 'paid'`, [bib]);
    return b.rowCount ? "purchased" : null;
  }

  async function reconcileBib(bib) {
    if (!rzp.keyId || !rzp.secret) return;
    const { rows } = await pool.query(
      `SELECT order_id FROM photo_orders WHERE bib = $1 AND status <> 'paid' AND created_at > now() - interval '3 days'`, [bib]);
    const auth = Buffer.from(rzp.keyId + ":" + rzp.secret).toString("base64");
    for (const o of rows) {
      try {
        const r = await fetch("https://api.razorpay.com/v1/orders/" + encodeURIComponent(o.order_id) + "/payments", { headers: { Authorization: "Basic " + auth } });
        const d = await r.json();
        const ok = (d.items || []).find(p => p.status === "captured");
        if (ok) await markPaid(o.order_id, ok.id, ok.amount);
      } catch (e) { console.error("photo reconcile failed:", e.message); }
    }
  }

  // Called from the Razorpay webhook and verify route. Returns true when a photo order was marked paid.
  async function markPaid(orderId, paymentId, paidPaise) {
    const up = await pool.query(
      `UPDATE photo_orders SET status = 'paid', payment_id = $1, paid_at = now()
       WHERE order_id = $2 AND status <> 'paid' AND ($3::int IS NULL OR amount = $3::int) RETURNING bib`,
      [paymentId, orderId, paidPaise == null ? null : paidPaise]);
    if (up.rowCount) console.log("photo order paid for BIB " + up.rows[0].bib + " (" + paymentId + ")");
    return up.rowCount > 0;
  }

  // BIB + mobile -> who is this athlete (BIB alone is guessable, so the mobile must match too)
  async function findAthlete(bib, mobile) {
    const { rows } = await pool.query(
      `SELECT name, bib FROM wave_phones WHERE upper(replace(bib,' ','')) = $1 AND phone = $2 LIMIT 1`,
      [bib, normPhone(mobile)]);
    return rows[0] || null;
  }

  // ---------- shaping results ----------
  async function shape(rows, level) {
    const paid = level === "paid";
    const heatInfo = await heatLabels();
    return Promise.all(rows.map(async r => ({
      id: r.id,
      w: r.width, h: r.height,
      taken_at: r.taken_at,
      heat: (r.heat_keys || []).map(k => heatInfo[k]).filter(Boolean)[0] || "",
      thumb: await sign(paid ? r.med_key : r.preview_key, 3600),
      hd: paid ? await sign(r.hd_key, 3600) : null,
    })));
  }
  let _heatCache = { at: 0, map: {}, list: [] };
  async function heatLabels() {
    if (Date.now() - _heatCache.at < 60000) return _heatCache.map;
    const { rows } = await pool.query(`SELECT category, wave, start_time FROM wave_schedule ORDER BY category = 'Solo' DESC, category = 'Pairs' DESC, wave`);
    const map = {}, list = [];
    rows.forEach(r => {
      const key = r.category + "-" + r.wave;
      map[key] = r.category + " · Wave " + r.wave + " · " + r.start_time;
      list.push({ key, label: map[key], category: r.category, wave: r.wave, start: r.start_time });
    });
    _heatCache = { at: Date.now(), map, list };
    return map;
  }
  const levelOf = tok => (tok && tok.lvl === "paid") ? "paid" : "preview";
  const pageOf = req => ({ limit: Math.min(parseInt(req.query.limit || "120", 10) || 120, MAX_RESULTS), offset: Math.max(parseInt(req.query.offset || "0", 10) || 0, 0) });

  // ================= public API =================
  app.get("/api/photos/config", async (req, res) => {
    try {
      await heatLabels();
      res.json({ success: true, price: cfg.price, configured: !!cfg.bucket, heats: _heatCache.list });
    } catch (e) { console.error("photos config error:", e); res.status(500).json({ success: false }); }
  });

  // BIB + mobile -> token with the access level
  app.post("/api/photos/access", async (req, res) => {
    try {
      await ready;
      if (limited("acc|" + req.ip, 30, 3600000)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
      const bib = normBib((req.body || {}).bib), mobile = (req.body || {}).mobile;
      if (!bib || normPhone(mobile).length !== 10) return res.status(400).json({ success: false, error: "Enter your BIB number and the 10-digit mobile number you registered with." });
      const a = await findAthlete(bib, mobile);
      if (!a) return res.status(404).json({ success: false, error: "We could not match this BIB number with that mobile number." });
      await reconcileBib(a.bib);
      const source = await isPaid(a.bib);
      const lvl = source ? "paid" : "preview";
      res.json({ success: true, token: signToken({ bib: a.bib, lvl }), level: lvl, source, name: a.name, bib: a.bib, price: cfg.price });
    } catch (e) { console.error("photos access error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  // Name + heat
  app.get("/api/photos/search", async (req, res) => {
    try {
      await ready;
      if (!needBucket(res)) return;
      if (limited("srch|" + req.ip, 120, 3600000)) return res.status(429).json({ success: false, error: "Too many searches. Please try again later." });
      const level = levelOf(tokenFrom(req));
      const heat = String(req.query.heat || "").slice(0, 30);
      const name = String(req.query.name || "").trim().slice(0, 80);
      const { limit, offset } = pageOf(req);
      if (!heat) return res.status(400).json({ success: false, error: "Please choose your wave." });
      let bibs = [], matchedNames = [];
      if (name) {
        const [cat, wave] = heat.split("-");
        const sch = await pool.query(`SELECT names FROM wave_schedule WHERE category = $1 AND wave = $2::int`, [cat, wave]);
        const lc = name.toLowerCase();
        (sch.rows[0] ? sch.rows[0].names : []).forEach(n => { if (String(n).toLowerCase().includes(lc)) matchedNames.push(n); });
        if (!matchedNames.length) return res.json({ success: true, mode: "none", photos: [], total: 0, message: "No athlete or team with that name in this wave. Check the spelling or the wave." });
        const b = await pool.query(`SELECT DISTINCT upper(replace(bib,' ','')) AS bib FROM wave_phones WHERE name = ANY($1) AND bib IS NOT NULL AND bib <> ''`, [matchedNames]);
        bibs = b.rows.map(r => r.bib);
      }
      let mode = "heat", rows, total;
      if (bibs.length) {
        const q = await pool.query(
          `SELECT *, count(*) OVER() AS total FROM photos WHERE $1 = ANY(heat_keys) AND bibs && $2 ORDER BY taken_at LIMIT $3 OFFSET $4`, [heat, bibs, limit, offset]);
        if (q.rowCount) { mode = "bib"; rows = q.rows; total = +q.rows[0].total; }
      }
      if (!rows) {
        const q = await pool.query(`SELECT *, count(*) OVER() AS total FROM photos WHERE $1 = ANY(heat_keys) ORDER BY taken_at LIMIT $2 OFFSET $3`, [heat, limit, offset]);
        rows = q.rows; total = rows.length ? +rows[0].total : 0;
      }
      res.json({ success: true, mode, matched: matchedNames, total, level, photos: await shape(rows, level) });
    } catch (e) { console.error("photos search error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  // Selfie -> AWS Rekognition
  app.post("/api/photos/search/face", async (req, res) => {
    try {
      await ready;
      if (!needBucket(res)) return;
      if (limited("face|" + req.ip, 12, 3600000)) return res.status(429).json({ success: false, error: "Too many selfie searches. Please try again in an hour." });
      const b = req.body || {};
      if (b.consent !== true) return res.status(400).json({ success: false, error: "Please tick the consent box to search with your selfie." });
      const m = String(b.image || "").match(/^data:image\/(jpeg|jpg|png);base64,(.+)$/);
      if (!m) return res.status(400).json({ success: false, error: "Please upload a JPG or PNG selfie." });
      const bytes = Buffer.from(m[2], "base64");
      if (bytes.length > 5 * 1024 * 1024) return res.status(400).json({ success: false, error: "That image is too large. Please use a selfie under 5 MB." });
      const level = levelOf(tokenFrom(req));
      const { client, sdk } = rek();
      let ids = new Map();
      try {
        const out = await client.send(new sdk.SearchFacesByImageCommand({
          CollectionId: cfg.collection, Image: { Bytes: bytes }, FaceMatchThreshold: cfg.threshold, MaxFaces: 1000, QualityFilter: "AUTO" }));
        (out.FaceMatches || []).forEach(f => {
          const id = f.Face && f.Face.ExternalImageId;
          if (id) ids.set(id, Math.max(ids.get(id) || 0, f.Similarity || 0));
        });
      } catch (e) {
        if (/no faces|InvalidParameter/i.test(String(e.name) + String(e.message))) {
          return res.status(422).json({ success: false, error: "We could not find a clear face in that selfie. Please use a well-lit, front-facing photo." });
        }
        throw e;
      }
      if (!ids.size) return res.json({ success: true, mode: "face", total: 0, photos: [], level, message: "No matching photos yet. Try another selfie, or search by name and wave." });
      const list = [...ids.keys()].slice(0, MAX_RESULTS);
      const q = await pool.query(`SELECT * FROM photos WHERE id = ANY($1) ORDER BY taken_at`, [list]);
      res.json({ success: true, mode: "face", total: q.rowCount, level, photos: await shape(q.rows, level) });
    } catch (e) { console.error("face search error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  // Photos where this athlete's BIB number was read
  app.get("/api/photos/mine", async (req, res) => {
    try {
      await ready;
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      if (!tok) return res.status(401).json({ success: false, error: "Please unlock with your BIB number first." });
      const { limit, offset } = pageOf(req);
      const q = await pool.query(`SELECT *, count(*) OVER() AS total FROM photos WHERE bibs && ARRAY[$1]::text[] ORDER BY taken_at LIMIT $2 OFFSET $3`, [String(tok.bib).toUpperCase(), limit, offset]);
      const level = levelOf(tok);
      res.json({ success: true, mode: "bib", total: q.rows.length ? +q.rows[0].total : 0, level, photos: await shape(q.rows, level) });
    } catch (e) { console.error("photos mine error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });

  // ---------- payment ----------
  app.post("/api/photos/pay/order", async (req, res) => {
    try {
      await ready;
      if (!rzp.keyId || !rzp.secret) return res.status(503).json({ success: false, error: "payments_not_configured" });
      const tok = readToken((req.body || {}).token);
      if (!tok) return res.status(401).json({ success: false, error: "Please unlock with your BIB number first." });
      if (await isPaid(tok.bib)) return res.status(409).json({ success: false, error: "This BIB already has full HD access." });
      const auth = Buffer.from(rzp.keyId + ":" + rzp.secret).toString("base64");
      const r = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST", headers: { Authorization: "Basic " + auth, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: cfg.price * 100, currency: "INR", receipt: ("ph_" + tok.bib + "_" + Date.now()).slice(0, 40), notes: { kind: "photos", bib: tok.bib } })
      });
      const order = await r.json();
      if (!r.ok) { console.error("photo order error:", order); return res.status(502).json({ success: false, error: "Could not start payment." }); }
      const ath = await pool.query(`SELECT phone FROM wave_phones WHERE upper(replace(bib,' ','')) = $1 LIMIT 1`, [tok.bib]);
      await pool.query(`INSERT INTO photo_orders (order_id, bib, phone, amount) VALUES ($1,$2,$3,$4)`, [order.id, tok.bib, ath.rows[0] ? ath.rows[0].phone : null, order.amount]);
      res.json({ success: true, key_id: rzp.keyId, order_id: order.id, amount: order.amount, bib: tok.bib });
    } catch (e) { console.error("photos pay order error:", e); res.status(500).json({ success: false, error: "Server error starting payment." }); }
  });

  app.post("/api/photos/pay/verify", async (req, res) => {
    try {
      if (!rzp.secret) return res.status(503).json({ success: false, error: "payments_not_configured" });
      const b = req.body || {};
      const expected = crypto.createHmac("sha256", rzp.secret).update(b.razorpay_order_id + "|" + b.razorpay_payment_id).digest("hex");
      if (!b.razorpay_signature || expected !== b.razorpay_signature) return res.status(400).json({ success: false, error: "Payment verification failed." });
      await markPaid(b.razorpay_order_id, b.razorpay_payment_id, null);
      const o = await pool.query(`SELECT bib FROM photo_orders WHERE order_id = $1 AND status = 'paid'`, [b.razorpay_order_id]);
      if (!o.rowCount) return res.status(404).json({ success: false, error: "Order not found." });
      res.json({ success: true, token: signToken({ bib: o.rows[0].bib, lvl: "paid" }), level: "paid" });
    } catch (e) { console.error("photos pay verify error:", e); res.status(500).json({ success: false, error: "Server error verifying payment." }); }
  });

  // ---------- downloads (paid tokens only) ----------
  app.get("/api/photos/download/:id", async (req, res) => {
    try {
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      if (!tok || tok.lvl !== "paid") return res.status(403).json({ success: false, error: "Downloads are available after payment." });
      const q = await pool.query(`SELECT hd_key FROM photos WHERE id = $1`, [String(req.params.id).slice(0, 64)]);
      if (!q.rowCount) return res.status(404).json({ success: false, error: "Photo not found." });
      const url = await sign(q.rows[0].hd_key, 300, { ResponseContentDisposition: 'attachment; filename="deadly-dozen-' + req.params.id + '.jpg"' });
      res.redirect(302, url);
    } catch (e) { console.error("photos download error:", e); res.status(500).json({ success: false }); }
  });

  // Download many photos as one ZIP (streamed – JPEGs are already compressed, so ZIP level 0)
  app.get("/api/photos/zip", async (req, res) => {
    try {
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      if (!tok || tok.lvl !== "paid") return res.status(403).json({ success: false, error: "Downloads are available after payment." });
      const ids = String(req.query.ids || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, MAX_RESULTS);
      if (!ids.length) return res.status(400).json({ success: false, error: "No photos selected." });
      const q = await pool.query(`SELECT id, hd_key FROM photos WHERE id = ANY($1) ORDER BY taken_at`, [ids]);
      const archiver = require("archiver");
      s3();
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="deadly-dozen-photos-' + tok.bib + '.zip"');
      const zip = archiver("zip", { store: true });
      zip.on("error", e => { console.error("zip error:", e); res.destroy(e); });
      zip.pipe(res);
      for (const r of q.rows) {
        const obj = await _s3.send(new _cmds.GetObjectCommand({ Bucket: cfg.bucket, Key: r.hd_key }));
        zip.append(obj.Body, { name: "deadly-dozen-" + r.id + ".jpg" });
        await new Promise(ok => { obj.Body.on("end", ok); obj.Body.on("error", ok); });
      }
      await zip.finalize();
    } catch (e) { console.error("photos zip error:", e); if (!res.headersSent) res.status(500).json({ success: false }); else res.end(); }
  });

  // ================= organiser API (used by tools/photo-ingest and the admin curl commands) =================
  app.post("/api/photos/admin/register", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const list = Array.isArray((req.body || {}).photos) ? req.body.photos : [];
    let n = 0;
    for (const p of list) {
      if (!p || !p.id || !p.hd_key || !p.med_key || !p.preview_key) continue;
      await pool.query(
        `INSERT INTO photos (id, hd_key, med_key, preview_key, taken_at, heat_keys, bibs, width, height)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET hd_key=EXCLUDED.hd_key, med_key=EXCLUDED.med_key, preview_key=EXCLUDED.preview_key,
           taken_at=EXCLUDED.taken_at, heat_keys=EXCLUDED.heat_keys, bibs=EXCLUDED.bibs, width=EXCLUDED.width, height=EXCLUDED.height`,
        [String(p.id).slice(0, 64), p.hd_key, p.med_key, p.preview_key, p.taken_at || null,
         Array.isArray(p.heat_keys) ? p.heat_keys : [], (Array.isArray(p.bibs) ? p.bibs : []).map(normBib), p.width || null, p.height || null]);
      n++;
    }
    res.json({ success: true, saved: n });
  });

  // body: { bibs: ["070001", ...], source: "included in entry", replace: false }
  app.post("/api/photos/admin/paid-bibs", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const b = req.body || {};
    const bibs = [...new Set((Array.isArray(b.bibs) ? b.bibs : []).map(normBib).filter(Boolean))];
    if (b.replace) await pool.query(`DELETE FROM photo_paid_bibs`);
    for (const bib of bibs) await pool.query(`INSERT INTO photo_paid_bibs (bib, source) VALUES ($1,$2) ON CONFLICT (bib) DO NOTHING`, [bib, String(b.source || "included").slice(0, 60)]);
    const c = await pool.query(`SELECT count(*)::int AS n FROM photo_paid_bibs`);
    res.json({ success: true, added: bibs.length, total: c.rows[0].n });
  });

  app.get("/api/photos/admin/stats", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const [p, t, o, pb] = await Promise.all([
      pool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE cardinality(bibs) > 0)::int AS with_bibs, count(*) FILTER (WHERE cardinality(heat_keys) > 0)::int AS with_heat FROM photos`),
      pool.query(`SELECT count(*)::int AS n FROM photo_paid_bibs`),
      pool.query(`SELECT count(*) FILTER (WHERE status='paid')::int AS paid, count(*) FILTER (WHERE status<>'paid')::int AS pending, coalesce(sum(amount) FILTER (WHERE status='paid'),0)::int AS paise FROM photo_orders`),
      pool.query(`SELECT bib, phone, status, created_at, paid_at FROM photo_orders ORDER BY created_at DESC LIMIT 50`)]);
    res.json({ success: true, photos: p.rows[0], included_bibs: t.rows[0].n, orders: o.rows[0], recent_orders: pb.rows });
  });

  // ================= coupons =================
  const normCode = v => String(v || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 30);

  // Athlete (unlocked with BIB + mobile) redeems a coupon -> free HD access, no payment
  app.post("/api/photos/coupon", async (req, res) => {
    try {
      await ready;
      if (limited("cpn|" + req.ip, 15, 3600000)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
      const tok = readToken((req.body || {}).token);
      if (!tok) return res.status(401).json({ success: false, error: "Please unlock with your BIB number first." });
      const code = normCode((req.body || {}).code);
      if (!code) return res.status(400).json({ success: false, error: "Enter your coupon code." });
      const c = await pool.query(`SELECT * FROM photo_coupons WHERE code = $1`, [code]);
      const cp = c.rows[0];
      if (!cp || !cp.active || (cp.expires_at && new Date(cp.expires_at) < new Date())) return res.status(404).json({ success: false, error: "This coupon code is not valid." });
      if (cp.bib && cp.bib !== tok.bib) return res.status(403).json({ success: false, error: "This coupon belongs to a different BIB number." });
      const again = await pool.query(`SELECT 1 FROM photo_coupon_uses WHERE code = $1 AND bib = $2`, [code, tok.bib]);
      if (!again.rowCount) {
        const up = await pool.query(`UPDATE photo_coupons SET used_count = used_count + 1 WHERE code = $1 AND used_count < max_uses RETURNING used_count`, [code]);
        if (!up.rowCount) return res.status(410).json({ success: false, error: "This coupon has already been used up." });
        await pool.query(`INSERT INTO photo_coupon_uses (code, bib) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [code, tok.bib]);
      }
      await pool.query(`INSERT INTO photo_paid_bibs (bib, source) VALUES ($1,$2) ON CONFLICT (bib) DO NOTHING`, [tok.bib, "coupon:" + code]);
      res.json({ success: true, token: signToken({ bib: tok.bib, lvl: "paid" }), level: "paid" });
    } catch (e) { console.error("coupon error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  app.post("/api/photos/admin/coupons", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const b = req.body || {};
    const count = Math.min(Math.max(parseInt(b.count || "1", 10) || 1, 1), 200);
    const maxUses = Math.min(Math.max(parseInt(b.max_uses || "1", 10) || 1, 1), 100000);
    const exp = b.expires_at ? new Date(b.expires_at) : null;
    if (exp && isNaN(exp)) return res.status(400).json({ success: false, error: "Bad expiry date" });
    const made = [];
    for (let i = 0; i < count; i++) {
      let code = count === 1 && b.code ? normCode(b.code) : (normCode(b.prefix || "DDP") + "-" + crypto.randomBytes(4).toString("hex").toUpperCase());
      if (!code) return res.status(400).json({ success: false, error: "Bad code" });
      const r = await pool.query(`INSERT INTO photo_coupons (code, max_uses, expires_at, note) VALUES ($1,$2,$3,$4) ON CONFLICT (code) DO NOTHING RETURNING code`,
        [code, maxUses, exp, String(b.note || "").slice(0, 120)]);
      if (r.rowCount) made.push(code); else if (count === 1) return res.status(409).json({ success: false, error: "That code already exists." });
    }
    res.json({ success: true, created: made });
  });

  // One personal coupon per athlete from an uploaded list. rows: [{bib, name, mobile}]. Safe to re-run: existing BIBs keep their code.
  app.post("/api/photos/admin/coupons/bulk", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const b = req.body || {};
    const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 5000);
    const prefix = normCode(b.prefix || "DD") || "DD";
    const exp = b.expires_at ? new Date(b.expires_at) : null;
    const seen = new Set(), out = [];
    for (const r of rows) {
      const bib = normBib(r && r.bib);
      if (!bib || seen.has(bib)) continue;
      if (!/^[A-Z0-9-]*\d[A-Z0-9-]*$/.test(bib)) continue;   // a BIB must contain a digit; skips summary/label rows
      seen.add(bib);
      const ex = await pool.query(`SELECT code FROM photo_coupons WHERE bib = $1 AND active ORDER BY created_at LIMIT 1`, [bib]);
      let code = ex.rows[0] && ex.rows[0].code, status = "existing";
      if (!code) {
        for (let t = 0; t < 5 && !code; t++) {
          const c = prefix + "-" + crypto.randomBytes(4).toString("hex").toUpperCase();
          const ins = await pool.query(`INSERT INTO photo_coupons (code, bib, max_uses, expires_at, note) VALUES ($1,$2,1,$3,$4) ON CONFLICT (code) DO NOTHING RETURNING code`,
            [c, bib, exp, String((r && r.name) || "").slice(0, 120)]);
          if (ins.rowCount) { code = c; status = "new"; }
        }
      }
      out.push({ bib, name: (r && r.name) || "", mobile: (r && r.mobile) || "", code, status });
    }
    res.json({ success: true, count: out.length, coupons: out });
  });

  // delete coupons: {codes:[...]} or {scope:"unused"|"all"}
  app.post("/api/photos/admin/coupons/delete", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {};
      let del;
      if (Array.isArray(b.codes)) {
        const codes = b.codes.map(normCode).filter(Boolean).slice(0, 5000);
        del = await pool.query(`DELETE FROM photo_coupons WHERE code = ANY($1) RETURNING code`, [codes]);
      } else if (b.scope === "unused") {
        del = await pool.query(`DELETE FROM photo_coupons WHERE used_count = 0 RETURNING code`);
      } else if (b.scope === "all") {
        del = await pool.query(`DELETE FROM photo_coupons RETURNING code`);
      } else return res.status(400).json({ success: false, error: "Nothing selected." });
      const gone = del.rows.map(r => r.code);
      if (gone.length) await pool.query(`DELETE FROM photo_coupon_uses WHERE code = ANY($1)`, [gone]);
      res.json({ success: true, deleted: gone.length });
    } catch (e) { console.error("coupon delete error:", e); res.status(500).json({ success: false, error: "Delete failed." }); }
  });

  app.get("/api/photos/admin/coupons", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const q = await pool.query(`SELECT code, bib, max_uses, used_count, expires_at, note, active, created_at FROM photo_coupons ORDER BY created_at DESC LIMIT 500`);
    res.json({ success: true, coupons: q.rows });
  });

  app.post("/api/photos/admin/coupons/toggle", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const code = normCode((req.body || {}).code);
    const q = await pool.query(`UPDATE photo_coupons SET active = $2 WHERE code = $1 RETURNING active`, [code, !!(req.body || {}).active]);
    res.json({ success: q.rowCount > 0, active: q.rows[0] && q.rows[0].active });
  });

  // ================= Google Drive import (organiser) =================
  // The Drive folder must be shared as "Anyone with the link – Viewer". Needs GOOGLE_API_KEY (Drive API enabled).
  const job = { running: false, total: 0, done: 0, skipped: 0, failed: 0, errors: [], started: null, finished: null, folder: "", phase: "idle" };
  const driveId = link => {
    const t = String(link || "").trim();
    const m = t.match(/\/folders\/([\w-]+)|[?&]id=([\w-]+)/);
    return m ? (m[1] || m[2]) : (/^[\w-]{15,}$/.test(t) ? t : null);
  };
  async function driveList(root, key) {
    const out = [], queue = [root];
    while (queue.length) {
      const folder = queue.shift(); let tok = "";
      do {
        const u = new URL("https://www.googleapis.com/drive/v3/files");
        u.searchParams.set("q", "'" + folder + "' in parents and trashed = false");
        u.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size)");
        u.searchParams.set("pageSize", "1000"); u.searchParams.set("key", key);
        u.searchParams.set("supportsAllDrives", "true"); u.searchParams.set("includeItemsFromAllDrives", "true");
        if (tok) u.searchParams.set("pageToken", tok);
        const r = await fetch(u), d = await r.json();
        if (!r.ok) throw new Error((d.error && d.error.message) || "Google Drive error " + r.status);
        (d.files || []).forEach(x => {
          if (x.mimeType === "application/vnd.google-apps.folder") queue.push(x.id);
          else if (x.mimeType === "image/jpeg" || /\.jpe?g$/i.test(x.name)) out.push(x);
        });
        tok = d.nextPageToken || "";
      } while (tok);
    }
    return out;
  }
  const mins = t => { const m = String(t || "").match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i); if (!m) return null; let h = +m[1]; const pm = (m[3] || "").toUpperCase(); if (pm === "PM" && h < 12) h += 12; if (pm === "AM" && h === 12) h = 0; return h * 60 + +m[2]; };

  async function watermarkBuf(buf) {
    const sharp = require("sharp");
    const m = await sharp(buf).rotate().resize({ width: 1000, withoutEnlargement: true }).toBuffer({ resolveWithObject: true });
    const w = m.info.width, h = m.info.height, f = Math.round(w / 9);
    const svg = Buffer.from(`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><g transform="rotate(-30 ${w / 2} ${h / 2})" font-family="Arial Black,Arial,sans-serif" font-weight="900" font-size="${f}" text-anchor="middle" fill="white" fill-opacity="0.55" stroke="black" stroke-opacity="0.35" stroke-width="2"><text x="${w / 2}" y="${h / 2 - f}">DEADLY DOZEN</text><text x="${w / 2}" y="${h / 2 + f * 0.2}">PREVIEW</text><text x="${w / 2}" y="${h / 2 + f * 1.4}">DEADLY DOZEN</text></g></svg>`);
    return sharp(m.data).composite([{ input: svg }]).jpeg({ quality: 55 }).toBuffer();
  }

  async function importOne(file, key, windowMin, sched) {
    const id = "g" + file.id;
    if ((await pool.query(`SELECT 1 FROM photos WHERE id = $1`, [id])).rowCount) { job.skipped++; return; }
    const r = await fetch("https://www.googleapis.com/drive/v3/files/" + file.id + "?alt=media&supportsAllDrives=true&key=" + key);
    if (!r.ok) throw new Error("download failed (" + r.status + ")");
    const buf = Buffer.from(await r.arrayBuffer());
    const sharp = require("sharp"), exifr = require("exifr");
    const meta = await sharp(buf).rotate().metadata();
    const ex = await exifr.parse(buf, ["DateTimeOriginal"]).catch(() => null);
    let taken = null, heat = [];
    if (ex && ex.DateTimeOriginal instanceof Date) {
      const d = ex.DateTimeOriginal;                       // camera wall-clock time (India time)
      taken = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) - 330 * 60000);
      const wall = d.getHours() * 60 + d.getMinutes();
      heat = sched.filter(w => w.m != null && wall >= w.m && wall < w.m + windowMin).map(w => w.key);
    }
    const med = await sharp(buf).rotate().resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    const pre = await watermarkBuf(buf);
    const keys = { hd_key: "hd/" + id + ".jpg", med_key: "med/" + id + ".jpg", preview_key: "preview/" + id + ".jpg" };
    s3();
    const put = (Key, Body) => _s3.send(new _cmds.PutObjectCommand({ Bucket: cfg.bucket, Key, Body, ContentType: "image/jpeg" }));
    await Promise.all([put(keys.hd_key, buf), put(keys.med_key, med), put(keys.preview_key, pre)]);
    const { client, sdk } = rek();
    await client.send(new sdk.IndexFacesCommand({ CollectionId: cfg.collection, Image: { Bytes: med }, ExternalImageId: id, MaxFaces: 15, QualityFilter: "AUTO" }));
    const t = await client.send(new sdk.DetectTextCommand({ Image: { Bytes: med } }));
    const bibs = [...new Set((t.TextDetections || []).filter(x => x.Type === "WORD" && x.Confidence > 85 && /^\d{3,6}$/.test(x.DetectedText)).map(x => x.DetectedText))];
    await pool.query(
      `INSERT INTO photos (id, hd_key, med_key, preview_key, taken_at, heat_keys, bibs, width, height) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`, [id, keys.hd_key, keys.med_key, keys.preview_key, taken, heat, bibs, meta.width, meta.height]);
    job.done++;
  }

  async function runImport(root, key, windowMin) {
    try {
      job.phase = "listing";
      const { client, sdk } = rek();
      try { await client.send(new sdk.CreateCollectionCommand({ CollectionId: cfg.collection })); }
      catch (e) { if (e.name !== "ResourceAlreadyExistsException") throw e; }
      const sch = await pool.query(`SELECT category, wave, start_time FROM wave_schedule`);
      const sched = sch.rows.map(r => ({ key: r.category + "-" + r.wave, m: mins(r.start_time) }));
      const list = await driveList(root, key);
      job.total = list.length; job.phase = "importing";
      require("sharp").cache(false);
      for (const f of list) {
        try { await importOne(f, key, windowMin, sched); }
        catch (e) { job.failed++; if (job.errors.length < 30) job.errors.push(f.name + ": " + e.message); }
      }
      job.phase = "finished";
    } catch (e) { job.phase = "error"; job.errors.push(e.message); console.error("import error:", e); }
    job.running = false; job.finished = new Date().toISOString();
  }

  app.post("/api/photos/admin/import", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    if (!cfg.bucket) return res.status(503).json({ success: false, error: "PHOTOS_BUCKET is not set in Render." });
    const key = process.env.GOOGLE_API_KEY;
    if (!key) return res.status(503).json({ success: false, error: "GOOGLE_API_KEY is not set in Render." });
    if (job.running) return res.status(409).json({ success: false, error: "An import is already running." });
    const root = driveId((req.body || {}).link);
    if (!root) return res.status(400).json({ success: false, error: "That does not look like a Google Drive folder link." });
    const windowMin = Math.min(Math.max(parseInt((req.body || {}).heat_minutes || "15", 10) || 15, 5), 90);
    Object.assign(job, { running: true, total: 0, done: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), finished: null, folder: root, phase: "listing" });
    runImport(root, key, windowMin);
    res.json({ success: true, started: true });
  });

  app.get("/api/photos/admin/import/status", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    res.json({ success: true, job });
  });

  // ================= import photos that are already in the S3 bucket =================
  async function indexBuffer(id, hdKey, buf, windowMin, sched) {
    const sharp = require("sharp"), exifr = require("exifr");
    const meta = await sharp(buf).rotate().metadata();
    const ex = await exifr.parse(buf, ["DateTimeOriginal"]).catch(() => null);
    let taken = null, heat = [];
    if (ex && ex.DateTimeOriginal instanceof Date) {
      const d = ex.DateTimeOriginal;
      taken = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) - 330 * 60000);
      const wall = d.getHours() * 60 + d.getMinutes();
      heat = sched.filter(w => w.m != null && wall >= w.m && wall < w.m + windowMin).map(w => w.key);
    }
    const med = await sharp(buf).rotate().resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    const pre = await watermarkBuf(buf);
    const keys = { med_key: "med/" + id + ".jpg", preview_key: "preview/" + id + ".jpg" };
    s3();
    const put = (Key, Body) => _s3.send(new _cmds.PutObjectCommand({ Bucket: cfg.bucket, Key, Body, ContentType: "image/jpeg" }));
    await Promise.all([put(keys.med_key, med), put(keys.preview_key, pre)]);
    const { client, sdk } = rek();
    await client.send(new sdk.IndexFacesCommand({ CollectionId: cfg.collection, Image: { Bytes: med }, ExternalImageId: id, MaxFaces: 15, QualityFilter: "AUTO" }));
    const t = await client.send(new sdk.DetectTextCommand({ Image: { Bytes: med } }));
    const bibs = [...new Set((t.TextDetections || []).filter(x => x.Type === "WORD" && x.Confidence > 85 && /^\d{3,6}$/.test(x.DetectedText)).map(x => x.DetectedText))];
    await pool.query(
      `INSERT INTO photos (id, hd_key, med_key, preview_key, taken_at, heat_keys, bibs, width, height) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`, [id, hdKey, keys.med_key, keys.preview_key, taken, heat, bibs, meta.width, meta.height]);
  }

  async function runImportS3(prefix, windowMin, srcBucket, srcRegion) {
    try {
      job.phase = "listing";
      const { client, sdk } = rek();
      try { await client.send(new sdk.CreateCollectionCommand({ CollectionId: cfg.collection })); }
      catch (e) { if (e.name !== "ResourceAlreadyExistsException") throw e; }
      const sch = await pool.query(`SELECT category, wave, start_time FROM wave_schedule`);
      const sched = sch.rows.map(r => ({ key: r.category + "-" + r.wave, m: mins(r.start_time) }));
      s3();
      const external = srcBucket && srcBucket !== cfg.bucket;
      const src = external ? new _cmds.S3Client({ region: srcRegion || cfg.region }) : _s3;
      const from = external ? srcBucket : cfg.bucket;
      const objs = []; let token;
      do {
        const r = await src.send(new _cmds.ListObjectsV2Command({ Bucket: from, Prefix: prefix, ContinuationToken: token }));
        (r.Contents || []).forEach(o => {
          if (/\.jpe?g$/i.test(o.Key) && !/^(med|preview)\//.test(o.Key)) objs.push(o.Key);
        });
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      job.total = objs.length; job.phase = "importing";
      require("sharp").cache(false);
      for (const key of objs) {
        try {
          const id = "s" + crypto.createHash("sha1").update(key).digest("hex").slice(0, 16);
          if ((await pool.query(`SELECT 1 FROM photos WHERE id = $1`, [id])).rowCount) { job.skipped++; continue; }
          const o = await src.send(new _cmds.GetObjectCommand({ Bucket: from, Key: key }));
          const buf = Buffer.from(await o.Body.transformToByteArray());
          let hdKey = key;
          if (external) {   // keep our own copy of the original so HD downloads work from our bucket
            hdKey = "hd/" + id + ".jpg";
            await _s3.send(new _cmds.PutObjectCommand({ Bucket: cfg.bucket, Key: hdKey, Body: buf, ContentType: "image/jpeg" }));
          }
          await indexBuffer(id, hdKey, buf, windowMin, sched);
          job.done++;
        } catch (e) { job.failed++; if (job.errors.length < 30) job.errors.push(key + ": " + e.message); }
      }
      job.phase = "finished";
    } catch (e) { job.phase = "error"; job.errors.push(e.message); console.error("s3 import error:", e); }
    job.running = false; job.finished = new Date().toISOString();
  }

  app.post("/api/photos/admin/import-s3", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    if (!cfg.bucket) return res.status(503).json({ success: false, error: "PHOTOS_BUCKET is not set in Render." });
    if (job.running) return res.status(409).json({ success: false, error: "An import is already running." });
    const prefix = String((req.body || {}).prefix || "").replace(/^\/+/, "").slice(0, 300);
    const windowMin = Math.min(Math.max(parseInt((req.body || {}).heat_minutes || "15", 10) || 15, 5), 90);
    const srcBucket = String((req.body || {}).source_bucket || "").trim().slice(0, 100);
    const srcRegion = String((req.body || {}).source_region || "").trim().slice(0, 30);
    Object.assign(job, { running: true, total: 0, done: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), finished: null, folder: "s3:" + (srcBucket || cfg.bucket) + "/" + prefix, phase: "listing" });
    runImportS3(prefix, windowMin, srcBucket, srcRegion);
    res.json({ success: true, started: true });
  });

  // ================= bulk delete (organiser) =================
  // scope "all" or "wave" (+ wave key like "Solo-1"). dry_run returns the count only; the real delete needs confirm:"DELETE".
  // Originals that were imported in place from your own bucket are NOT deleted (only files this site created: hd/ med/ preview/).
  app.post("/api/photos/admin/delete", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {};
      if (job.running) return res.status(409).json({ success: false, error: "An import is running. Wait for it to finish." });
      const scope = b.scope === "wave" ? "wave" : "all";
      const wave = String(b.wave || "").slice(0, 30);
      if (scope === "wave" && !wave) return res.status(400).json({ success: false, error: "Choose a wave." });
      const q = scope === "all"
        ? await pool.query(`SELECT id, hd_key, med_key, preview_key FROM photos`)
        : await pool.query(`SELECT id, hd_key, med_key, preview_key FROM photos WHERE $1 = ANY(heat_keys)`, [wave]);
      const rows = q.rows;
      if (b.dry_run) return res.json({ success: true, count: rows.length });
      if (b.confirm !== "DELETE") return res.status(400).json({ success: false, error: 'Type DELETE to confirm.' });
      if (!rows.length) return res.json({ success: true, deleted: 0 });
      if (!needBucket(res)) return;
      const ids = rows.map(r => r.id);
      const keys = [];
      rows.forEach(r => { keys.push(r.med_key, r.preview_key); if (/^hd\//.test(r.hd_key)) keys.push(r.hd_key); });
      s3();
      let objectErrors = 0;
      for (let i = 0; i < keys.length; i += 1000) {
        const out = await _s3.send(new _cmds.DeleteObjectsCommand({ Bucket: cfg.bucket, Delete: { Objects: keys.slice(i, i + 1000).map(Key => ({ Key })), Quiet: true } }));
        objectErrors += (out.Errors || []).length;
      }
      // faces: whole collection for "all", otherwise only the faces of these photos
      const { client, sdk } = rek();
      if (scope === "all") {
        try { await client.send(new sdk.DeleteCollectionCommand({ CollectionId: cfg.collection })); }
        catch (e) { if (e.name !== "ResourceNotFoundException") throw e; }
      } else {
        const want = new Set(ids); let token; const faceIds = [];
        do {
          const out = await client.send(new sdk.ListFacesCommand({ CollectionId: cfg.collection, NextToken: token, MaxResults: 4096 }));
          (out.Faces || []).forEach(f => { if (want.has(f.ExternalImageId)) faceIds.push(f.FaceId); });
          token = out.NextToken;
        } while (token);
        for (let i = 0; i < faceIds.length; i += 4096) {
          await client.send(new sdk.DeleteFacesCommand({ CollectionId: cfg.collection, FaceIds: faceIds.slice(i, i + 4096) }));
        }
      }
      await pool.query(`DELETE FROM photos WHERE id = ANY($1)`, [ids]);
      res.json({ success: true, deleted: ids.length, file_errors: objectErrors });
    } catch (e) { console.error("photos delete error:", e); res.status(500).json({ success: false, error: "Delete failed: " + (e.message || "server error") }); }
  });

  return { markPaid, reconcileBib };
};
