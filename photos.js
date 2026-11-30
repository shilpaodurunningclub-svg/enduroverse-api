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
      if (!heat) return res.status(400).json({ success: false, error: "Please choose your heat." });
      let bibs = [], matchedNames = [];
      if (name) {
        const [cat, wave] = heat.split("-");
        const sch = await pool.query(`SELECT names FROM wave_schedule WHERE category = $1 AND wave = $2::int`, [cat, wave]);
        const lc = name.toLowerCase();
        (sch.rows[0] ? sch.rows[0].names : []).forEach(n => { if (String(n).toLowerCase().includes(lc)) matchedNames.push(n); });
        if (!matchedNames.length) return res.json({ success: true, mode: "none", photos: [], total: 0, message: "No athlete or team with that name in this heat. Check the spelling or the heat." });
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
      if (!ids.size) return res.json({ success: true, mode: "face", total: 0, photos: [], level, message: "No matching photos yet. Try another selfie, or search by name and heat." });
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

  return { markPaid, reconcileBib };
};
