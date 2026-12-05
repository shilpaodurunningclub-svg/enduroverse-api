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
    await pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`);
    await pool.query(`CREATE INDEX IF NOT EXISTS photos_heat_idx ON photos USING GIN (heat_keys)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS photos_bibs_idx ON photos USING GIN (bibs)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_paid_bibs (bib TEXT PRIMARY KEY, source TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_orders (
      order_id TEXT PRIMARY KEY, bib TEXT, phone TEXT, amount INT, status TEXT DEFAULT 'created',
      payment_id TEXT, created_at TIMESTAMPTZ DEFAULT now(), paid_at TIMESTAMPTZ)`);
    await pool.query(`ALTER TABLE photo_orders ADD COLUMN IF NOT EXISTS kind TEXT`);
    await pool.query(`ALTER TABLE photo_orders ADD COLUMN IF NOT EXISTS pick_ids TEXT`);
    await pool.query(`ALTER TABLE photo_orders ADD COLUMN IF NOT EXISTS credits INT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_picks (bib TEXT, photo_id TEXT, order_id TEXT, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (bib, photo_id))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_grants (bib TEXT PRIMARY KEY, allowance INT NOT NULL DEFAULT 25, grp TEXT, name TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`ALTER TABLE photo_grants ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE photo_grants ADD COLUMN IF NOT EXISTS email TEXT`);
    await pool.query(`ALTER TABLE photo_grants ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE photo_grants ADD COLUMN IF NOT EXISTS invite_error TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_coupons (
      code TEXT PRIMARY KEY, max_uses INT DEFAULT 1, used_count INT DEFAULT 0, expires_at TIMESTAMPTZ,
      note TEXT, active BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`ALTER TABLE photo_coupons ADD COLUMN IF NOT EXISTS bib TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_settings (k TEXT PRIMARY KEY, v TEXT)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_otps (id SERIAL PRIMARY KEY, email TEXT, bib TEXT, code_hash TEXT, expires_at TIMESTAMPTZ, attempts INT DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_athletes (bib TEXT, email TEXT, verified_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (bib, email))`);
    await pool.query(`ALTER TABLE photo_athletes ADD COLUMN IF NOT EXISTS face_id TEXT`);
    await pool.query(`ALTER TABLE photo_athletes ADD COLUMN IF NOT EXISTS face_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE photo_athletes ADD COLUMN IF NOT EXISTS face_main_id TEXT`);
    await pool.query(`ALTER TABLE photo_orders ADD COLUMN IF NOT EXISTS email TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_activity (id SERIAL PRIMARY KEY, bib TEXT, email TEXT, action TEXT, detail TEXT, at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_allowed_emails (bib TEXT, email TEXT, added_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (bib, email))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_visits (day DATE PRIMARY KEY, views INT DEFAULT 0, visitors INT DEFAULT 0)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_visitors (day DATE, h TEXT, PRIMARY KEY (day, h))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS photo_coupon_uses (code TEXT, bib TEXT, used_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (code, bib))`);
  })().catch(e => console.error("photos schema error:", e));

  // ---------- helpers ----------
  const normPhone = v => String(v || "").replace(/\D/g, "").slice(-10);
  const normBib = v => String(v || "").replace(/\s+/g, "").toUpperCase().slice(0, 12);
  const b64u = b => Buffer.from(b).toString("base64url");
  const athColl = () => cfg.collection + "-athletes";
  const logAct = (tok, action, detail) => pool.query(`INSERT INTO photo_activity (bib, email, action, detail) VALUES ($1,$2,$3,$4)`,
    [tok && tok.bib || null, tok && tok.email || null, action, String(detail || "").slice(0, 200)]).catch(() => {});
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
  // Real visitor IP. Behind Render's proxy req.ip is the proxy itself, which made every participant share ONE rate-limit bucket.
  const clientIp = req => String(req.headers["cf-connecting-ip"] || String(req.headers["x-forwarded-for"] || "").split(",")[0] || req.ip || "").trim();
  function limited(key, max, windowMs) {
    const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) { hits.set(key, arr); return true; } // blocked requests do not extend the block
    arr.push(now); hits.set(key, arr);
    return false;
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
    const b = await pool.query(`SELECT 1 FROM photo_orders WHERE bib = $1 AND status = 'paid' AND coalesce(kind,'bundle') = 'bundle'`, [bib]);
    return b.rowCount ? "purchased" : null;
  }

  // ---------- pay per photo (packs) ----------
  const PACK_PRICE = { 5: parseInt(process.env.PHOTO_PRICE_5 || "599", 10), 10: parseInt(process.env.PHOTO_PRICE_10 || "1099", 10) };
  const MAX_PICK = 15;
  // cheapest way to cover n photos with packs of 5 and 10. On equal cost, take the bigger total so the buyer keeps more credits.
  function packQuote(n) {
    const cost = [0], size = [0];
    for (let i = 1; i <= n; i++) {
      let bc = Infinity, bs = 0;
      for (const k of [5, 10]) { const j = Math.max(0, i - k), c = PACK_PRICE[k] + cost[j], sz = k + size[j]; if (c < bc || (c === bc && sz > bs)) { bc = c; bs = sz; } }
      cost.push(bc); size.push(bs);
    }
    return { cost: cost[n], size: size[n] };
  }
  // photo credits left = photos covered by packs the BIB paid for, minus photos already chosen
  async function grantOf(bib) {
    if (!bib) return null;
    const g = await pool.query(`SELECT allowance, used_at IS NOT NULL AS finished FROM photo_grants WHERE bib = $1`, [bib]);
    return g.rowCount ? { allowance: g.rows[0].allowance, finished: g.rows[0].finished } : null;
  }
  // photos still available to unlock without paying: free allowance (one shot, until finished) + any paid pack credit left
  async function creditsOf(bib) {
    if (!bib) return 0;
    const a = await pool.query(`SELECT coalesce(sum(credits),0)::int AS c FROM photo_orders WHERE bib = $1 AND status = 'paid' AND kind = 'pack'`, [bib]);
    const b = await pool.query(`SELECT count(*) FILTER (WHERE order_id = 'grant')::int AS g, count(*) FILTER (WHERE order_id IS DISTINCT FROM 'grant')::int AS o FROM photo_picks WHERE bib = $1`, [bib]);
    const gr = await grantOf(bib);
    const freeLeft = gr && !gr.finished ? Math.max(gr.allowance - b.rows[0].g, 0) : 0;
    return Math.max(a.rows[0].c - b.rows[0].o, 0) + freeLeft;
  }
  async function picksOf(bib) {
    if (!bib) return new Set();
    const r = await pool.query(`SELECT photo_id FROM photo_picks WHERE bib = $1`, [bib]);
    return new Set(r.rows.map(x => x.photo_id));
  }

  async function reconcileBib(bib) {
    if (!rzp.keyId || !rzp.secret) return;
    const { rows } = await pool.query(
      `SELECT order_id FROM photo_orders WHERE bib = $1 AND status NOT IN ('paid','void') AND created_at > now() - interval '3 days'`, [bib]);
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
       WHERE order_id = $2 AND status NOT IN ('paid','void') AND ($3::int IS NULL OR amount = $3::int) RETURNING bib, kind, pick_ids, email, amount`,
      [paymentId, orderId, paidPaise == null ? null : paidPaise]);
    if (up.rowCount) {
      console.log("photo order paid for BIB " + up.rows[0].bib + " (" + paymentId + ")");
      if (up.rows[0].kind === "pack" && up.rows[0].pick_ids) {
        for (const id of String(up.rows[0].pick_ids).split(",").filter(Boolean))
          await pool.query(`INSERT INTO photo_picks (bib, photo_id, order_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [up.rows[0].bib, id, orderId]);
      }
      sendPaymentMail(up.rows[0], orderId, paymentId);
    }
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
  async function shape(rows, level, picks) {
    const heatInfo = await heatLabels();
    return Promise.all(rows.map(async r => {
      const un = level === "paid" || !!(picks && picks.has(r.id));
      return {
        id: r.id,
        w: r.width, h: r.height,
        taken_at: r.taken_at,
        heat: (r.heat_keys || []).map(k => heatInfo[k]).filter(Boolean)[0] || "",
        thumb: await sign(un ? r.med_key : r.preview_key, 3600),
        hd: un ? await sign(r.hd_key, 3600) : null,
        unlocked: un && level !== "paid",
      };
    }));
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


  // ---------- gallery "link mode": payment on our site, photos stay on the photographer's platform ----------
  async function getSettings() {
    await ready;
    const q = await pool.query(`SELECT k, v FROM photo_settings`);
    const o = {}; q.rows.forEach(r => { o[r.k] = r.v; }); return o;
  }
  const okUrl = u => /^https:\/\/[^\s]+$/i.test(String(u || "")) ? String(u).slice(0, 500) : "";

  app.get("/api/photos/gallery", async (req, res) => {
    try {
      const tok = tokenFrom(req);
      if (!tok) return res.status(401).json({ success: false, error: "Please unlock with your BIB number first." });
      const st = await getSettings();
      if (tok.lvl !== "paid") return res.json({ success: true, level: "preview", preview_url: st.preview_url || "" });
      res.json({ success: true, level: "paid", url: st.gallery_url || "", pin: st.gallery_pin || "", note: st.gallery_note || "" });
    } catch (e) { console.error("gallery link error:", e); res.status(500).json({ success: false }); }
  });

  app.get("/api/photos/admin/settings", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    res.json({ success: true, settings: await getSettings() });
  });
  app.post("/api/photos/admin/settings", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const b = req.body || {};
    const vals = { mode: b.mode === "link" ? "link" : "import", gallery_url: okUrl(b.gallery_url), preview_url: okUrl(b.preview_url),
      gallery_pin: String(b.gallery_pin || "").slice(0, 100), gallery_note: String(b.gallery_note || "").slice(0, 300) };
    if (vals.mode === "link" && !vals.gallery_url) return res.status(400).json({ success: false, error: "Enter the gallery link (must start with https://)." });
    for (const k of Object.keys(vals)) await pool.query(`INSERT INTO photo_settings (k, v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [k, vals[k]]);
    res.json({ success: true });
  });

  // ================= BIB + email (OTP) verification =================
  async function sendMailRaw(to, subject, html) {
    const useSmtp = !!(process.env.SMTP_HOST || process.env.EMAIL_USER);
    const key = process.env.RESEND_API_KEY;
    if (!useSmtp && !key) throw new Error("mail_not_configured");
    if (useSmtp) {
      const nodemailer = require("nodemailer");
      const port = parseInt(process.env.SMTP_PORT || "587", 10);
      const user = process.env.SMTP_USER || process.env.EMAIL_USER, pass = process.env.SMTP_PASS || process.env.EMAIL_PASS;
      const tx = nodemailer.createTransport({ host: process.env.SMTP_HOST || "smtp.gmail.com", port, secure: port === 465, auth: user ? { user, pass } : undefined });
      await tx.sendMail({ from: process.env.MAIL_FROM || process.env.EMAIL_FROM || user, to, replyTo: "india@deadlydozen.in", subject, html });
    } else {
      const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ reply_to: "india@deadlydozen.in", from: process.env.MAIL_FROM || "Deadly Dozen <onboarding@resend.dev>", to: [to], subject, html }) });
      if (!r.ok) throw new Error("resend " + r.status);
    }
  }
  async function sendOtpMail(to, code) {
    const subject = "Your Deadly Dozen photo access code: " + code;
    const html = `<div style="font-family:Arial,sans-serif;max-width:480px"><h2>Deadly Dozen India – Race Photos</h2><p>Your verification code is</p><p style="font-size:32px;letter-spacing:6px;font-weight:bold">${code}</p><p>It is valid for 10 minutes. If you did not ask for it, you can ignore this email.</p></div>`;
    await sendMailRaw(to, subject, html);
  }
  const pageUrl = () => process.env.PHOTOS_PAGE_URL || "https://headless-qicjditfepb-shilpaodurunningcl-1412.wix-site-host.com/photos.html";
  // Payment confirmation, sent once when an order is first marked paid (verify, webhook or reconcile). Never blocks or fails the payment.
  async function sendPaymentMail(o, orderId, paymentId) {
    try {
      if (!o.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) return;
      const n = String(o.pick_ids || "").split(",").filter(Boolean).length;
      const what = o.kind === "pack" ? (n + " race photo" + (n > 1 ? "s" : "") + " (HD, no watermark)") : "all your race photos (HD, no watermark, with ZIP download)";
      const rs = "Rs " + (o.amount / 100).toLocaleString("en-IN");
      const link = pageUrl();
      const html = `<div style="font-family:Arial,sans-serif;max-width:520px"><h2>Deadly Dozen India – Race Photos</h2><p><b>Payment received. Thank you!</b></p>
<table style="border-collapse:collapse;font-size:15px"><tr><td style="padding:4px 14px 4px 0;color:#666">BIB</td><td><b>${o.bib}</b></td></tr><tr><td style="padding:4px 14px 4px 0;color:#666">Unlocked</td><td>${what}</td></tr><tr><td style="padding:4px 14px 4px 0;color:#666">Amount paid</td><td>${rs}</td></tr><tr><td style="padding:4px 14px 4px 0;color:#666">Payment ID</td><td>${paymentId || ""}</td></tr><tr><td style="padding:4px 14px 4px 0;color:#666">Order ID</td><td>${orderId}</td></tr></table>
<p>Open your gallery, sign in with your BIB and this email, and tap the HD button on your photos:</p><p><a href="${link}" style="background:#e0392c;color:#fff;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block">Open my photos</a></p>
<p style="color:#666;font-size:13px">Questions? Reply to this email or write to india@deadlydozen.in with your BIB number.</p></div>`;
      await sendMailRaw(o.email, "Deadly Dozen photos: payment received for BIB " + o.bib, html);
    } catch (e) { console.error("payment mail failed for BIB " + o.bib + ":", e.message); }
  }
  const emailOk = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);
  const hashCode = (email, bib, code) => crypto.createHmac("sha256", cfg.tokenSecret).update(email + "|" + bib + "|" + code).digest("hex");

  // Email allowlist: a BIB that has at least one allowed email can only be used with one of them. BIBs with no entries behave as before.
  async function emailAllowed(bib, email) {
    const r = await pool.query(`SELECT email FROM photo_allowed_emails WHERE bib = $1`, [bib]);
    // Gmail ignores dots and +tags, so deepti.trivedi71@gmail.com and deeptitrivedi71@gmail.com are the same mailbox.
    const canon = e => { e = String(e || "").toLowerCase(); const [u, d] = e.split("@"); return (d === "gmail.com" || d === "googlemail.com") ? u.split("+")[0].replace(/\./g, "") + "@gmail.com" : e; };
    return !r.rowCount || r.rows.some(x => canon(x.email) === canon(email));
  }
  const NOT_ALLOWED_MSG = "This email is not registered for this BIB. Please use the email you gave at registration, or write to india@deadlydozen.in with your BIB number and your new email.";

  app.post("/api/photos/otp/send", async (req, res) => {
    try {
      await ready;
      const bib = normBib((req.body || {}).bib), email = String((req.body || {}).email || "").trim().toLowerCase().slice(0, 254);
      if (!bib || !emailOk(email)) return res.status(400).json({ success: false, error: "Enter your BIB number and a valid email address." });
      if (limited("otps|" + clientIp(req), 40, 3600000) || limited("otpe|" + email + bib, 10, 900000)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again in a few minutes." });
      const a = await pool.query(`SELECT name FROM wave_phones WHERE upper(replace(bib,' ','')) = $1 LIMIT 1`, [bib]);
      // a BIB the organiser added to the allowed-email list can log in even if it is missing from the race list
      if (!a.rowCount && !(await isPaid(bib)) && !(await pool.query(`SELECT 1 FROM photo_allowed_emails WHERE bib = $1 LIMIT 1`, [bib])).rowCount) return res.status(404).json({ success: false, error: "We could not find this BIB number. Please check it." });
      if (!(await emailAllowed(bib, email))) return res.status(403).json({ success: false, error: NOT_ALLOWED_MSG });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      await pool.query(`DELETE FROM photo_otps WHERE email = $1 AND bib = $2`, [email, bib]);
      await pool.query(`INSERT INTO photo_otps (email, bib, code_hash, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes')`, [email, bib, hashCode(email, bib, code)]);
      try { await sendOtpMail(email, code); }
      catch (e) { console.error("otp mail error:", e.message); return res.status(503).json({ success: false, error: "We could not send the email right now. Please try again shortly." }); }
      res.json({ success: true });
    } catch (e) { console.error("otp send error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  app.post("/api/photos/otp/verify", async (req, res) => {
    try {
      await ready;
      const bib = normBib((req.body || {}).bib), email = String((req.body || {}).email || "").trim().toLowerCase().slice(0, 254);
      const code = String((req.body || {}).code || "").replace(/\D/g, "").slice(0, 6);
      if (!bib || !emailOk(email) || code.length !== 6) return res.status(400).json({ success: false, error: "Enter the 6-digit code from your email." });
      if (limited("otpv|" + clientIp(req), 120, 3600000)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
      if (!(await emailAllowed(bib, email))) return res.status(403).json({ success: false, error: NOT_ALLOWED_MSG });
      const q = await pool.query(`SELECT id, code_hash, attempts FROM photo_otps WHERE email = $1 AND bib = $2 AND expires_at > now() ORDER BY id DESC LIMIT 1`, [email, bib]);
      const o = q.rows[0];
      if (!o || o.attempts >= 5) return res.status(400).json({ success: false, error: "This code has expired. Please request a new one." });
      const got = hashCode(email, bib, code), a = Buffer.from(got), b = Buffer.from(o.code_hash);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        await pool.query(`UPDATE photo_otps SET attempts = attempts + 1 WHERE id = $1`, [o.id]);
        return res.status(400).json({ success: false, error: "That code is not correct." });
      }
      await pool.query(`DELETE FROM photo_otps WHERE email = $1 AND bib = $2`, [email, bib]);
      await pool.query(`INSERT INTO photo_athletes (bib, email) VALUES ($1,$2) ON CONFLICT (bib, email) DO UPDATE SET verified_at = now()`, [bib, email]);
      await reconcileBib(bib);
      const source = await isPaid(bib), lvl = source ? "paid" : "preview";
      const n = await pool.query(`SELECT name FROM wave_phones WHERE upper(replace(bib,' ','')) = $1 LIMIT 1`, [bib]);
      const hf = await pool.query(`SELECT face_main_id FROM photo_athletes WHERE bib = $1 AND email = $2`, [bib, email]);
      res.json({ success: true, token: signToken({ bib, email, lvl }), level: lvl, source, name: n.rows[0] ? n.rows[0].name : "", bib, price: cfg.price, has_face: !!(hf.rows[0] && hf.rows[0].face_main_id), grant: !!(await grantOf(bib)) });
    } catch (e) { console.error("otp verify error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  // organiser: who verified (for follow-up emails)
  app.get("/api/photos/admin/athletes", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const q = await pool.query(`SELECT a.bib, a.email, a.verified_at, (a.face_id IS NOT NULL) AS face_registered, a.face_at,
        (SELECT count(*) FROM photo_activity x WHERE x.bib = a.bib AND x.email = a.email AND x.action = 'face_search')::int AS searches,
        (SELECT count(*) FROM photo_activity x WHERE x.bib = a.bib AND x.email = a.email AND x.action IN ('download','zip'))::int AS downloads,
        (SELECT count(*) FROM photo_activity x WHERE x.bib = a.bib AND x.email = a.email AND x.action = 'face_rejected')::int AS rejected
      FROM photo_athletes a ORDER BY a.verified_at DESC LIMIT 2000`);
    res.json({ success: true, athletes: q.rows });
  });

  // organiser: look up one BIB (or part of a name / email) – race list, paid status, verification, face, orders, coupons
  app.get("/api/photos/admin/lookup", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const raw = String(req.query.q || "").trim().slice(0, 80);
      if (!raw) return res.status(400).json({ success: false, error: "Type a BIB, name or email." });
      const like = "%" + raw.toLowerCase().replace(/[%_]/g, "") + "%", bib = normBib(raw);
      const race = await pool.query(`SELECT DISTINCT name, upper(replace(bib,' ','')) AS bib FROM wave_phones
        WHERE upper(replace(bib,' ','')) = $1 OR lower(name) LIKE $2 ORDER BY bib LIMIT 15`, [bib, like]);
      const bibs = [...new Set([bib, ...race.rows.map(r => r.bib)].filter(Boolean))];
      const out = [];
      for (const b of bibs.slice(0, 15)) {
        const nm = race.rows.find(r => r.bib === b);
        const paid = await pool.query(`SELECT source FROM photo_paid_bibs WHERE bib = $1`, [b]);
        const bought = paid.rowCount ? null : await isPaid(b);
        const ath = await pool.query(`SELECT email, verified_at, (face_id IS NOT NULL) AS face_registered FROM photo_athletes WHERE bib = $1 ORDER BY verified_at DESC`, [b]);
        const ord = await pool.query(`SELECT status, amount FROM photo_orders WHERE bib = $1`, [b]);
        const cp = await pool.query(`SELECT code, used_count, max_uses, active FROM photo_coupons WHERE bib = $1`, [b]).catch(() => ({ rows: [] }));
        const ph = await pool.query(`SELECT count(*)::int AS n FROM photos WHERE $1 = ANY(bibs)`, [b]);
        const pk = await pool.query(`SELECT count(*)::int AS n FROM photo_picks WHERE bib = $1`, [b]).catch(() => ({ rows: [{ n: 0 }] }));
        const fb = await pool.query(`SELECT detail, to_char(at AT TIME ZONE 'Asia/Kolkata','DD Mon HH24:MI') AS at FROM photo_activity WHERE bib = $1 AND action = 'face_rejected' ORDER BY id DESC LIMIT 1`, [b]).catch(() => ({ rows: [] }));
        const gr = await pool.query(`SELECT allowance, grp, name, (SELECT count(*)::int FROM photo_picks p WHERE p.bib = g.bib AND p.order_id = 'grant') AS used FROM photo_grants g WHERE bib = $1`, [b]).catch(() => ({ rows: [] }));
        out.push({ bib: b, in_race_list: !!nm, name: nm ? nm.name : (gr.rows[0] ? gr.rows[0].name : ""), free_allowance: gr.rows[0] ? gr.rows[0].allowance : 0, free_used: gr.rows[0] ? gr.rows[0].used : 0, group: gr.rows[0] ? gr.rows[0].grp : "", paid: !!paid.rowCount || !!bought, paid_source: paid.rows[0] ? paid.rows[0].source : (bought ? "paid on site" : ""),
          photos_bought: pk.rows[0].n,
          last_face_block: fb.rows[0] ? fb.rows[0].detail + " (" + fb.rows[0].at + " IST)" : "",
          emails: ath.rows, orders: ord.rows, coupons: cp.rows, photos_tagged: ph.rows[0].n });
      }
      const byEmail = await pool.query(`SELECT bib, email, verified_at, (face_id IS NOT NULL) AS face_registered FROM photo_athletes WHERE lower(email) LIKE $1 ORDER BY verified_at DESC LIMIT 15`, [like]);
      res.json({ success: true, query: raw, results: out, by_email: byEmail.rows });
    } catch (e) { console.error("lookup error:", e); res.status(500).json({ success: false, error: "Server error" }); }
  });

  // organiser: let an athlete register a different face (removes the saved face template)
  app.post("/api/photos/admin/athletes/reset-face", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib((req.body || {}).bib);
      const rows = (await pool.query(`SELECT face_id, face_main_id FROM photo_athletes WHERE bib = $1 AND (face_id IS NOT NULL OR face_main_id IS NOT NULL)`, [bib])).rows;
      const { client, sdk } = rek();
      const ids = rows.map(r => r.face_id).filter(f => f && f !== "existing");
      try {
        let tokn; const found = [];
        do {
          const out = await client.send(new sdk.ListFacesCommand({ CollectionId: athColl(), NextToken: tokn, MaxResults: 4096 }));
          (out.Faces || []).forEach(f => { if (f.ExternalImageId === bib) found.push(f.FaceId); });
          tokn = out.NextToken;
        } while (tokn);
        const all = [...new Set(ids.concat(found))];
        if (all.length) await client.send(new sdk.DeleteFacesCommand({ CollectionId: athColl(), FaceIds: all }));
      } catch (e) { if (e.name !== "ResourceNotFoundException") throw e; }
      const mainIds = rows.map(r => r.face_main_id).filter(Boolean);
      if (mainIds.length) { try { await client.send(new sdk.DeleteFacesCommand({ CollectionId: cfg.collection, FaceIds: mainIds })); } catch (e) { if (e.name !== "ResourceNotFoundException") throw e; } }
      await pool.query(`UPDATE photo_athletes SET face_id = NULL, face_at = NULL, face_main_id = NULL WHERE bib = $1`, [bib]);
      logAct({ bib }, "face_reset", "by organiser");
      res.json({ success: true });
    } catch (e) { console.error("reset face error:", e); res.status(500).json({ success: false, error: "Reset failed." }); }
  });

  // organiser: every BIB the gallery knows about (race list + paid list + coupon BIBs). No phone numbers.
  app.get("/api/photos/admin/bibs", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const q = await pool.query(`
        WITH all_bibs AS (
          SELECT upper(replace(bib,' ','')) AS bib, max(name) AS name FROM wave_phones WHERE bib IS NOT NULL AND bib <> '' GROUP BY 1
          UNION SELECT bib, NULL FROM photo_paid_bibs
          UNION SELECT upper(replace(bib,' ','')), NULL FROM photo_coupons WHERE bib IS NOT NULL AND bib <> ''
        ), b AS (SELECT bib, max(name) AS name FROM all_bibs GROUP BY bib)
        SELECT b.bib, COALESCE(b.name,'') AS name,
          EXISTS (SELECT 1 FROM wave_phones w WHERE upper(replace(w.bib,' ','')) = b.bib) AS in_race_list,
          EXISTS (SELECT 1 FROM photo_paid_bibs p WHERE p.bib = b.bib) AS paid_list,
          EXISTS (SELECT 1 FROM photo_coupons c WHERE upper(replace(c.bib,' ','')) = b.bib) AS has_coupon,
          EXISTS (SELECT 1 FROM photo_orders o WHERE o.bib = b.bib AND o.status = 'paid') AS bought,
          (SELECT count(*)::int FROM photo_athletes a WHERE a.bib = b.bib) AS verified_emails,
          EXISTS (SELECT 1 FROM photo_athletes a WHERE a.bib = b.bib AND a.face_id IS NOT NULL) AS face_registered
        FROM b ORDER BY b.bib`);
      res.json({ success: true, total: q.rowCount, bibs: q.rows });
    } catch (e) { console.error("bibs list error:", e); res.status(500).json({ success: false, error: "Server error" }); }
  });

  // organiser: delete one verified athlete entry (BIB + email) and its saved face templates.
  // Orders, paid status and coupons are NOT touched. The athlete can verify and register again afterwards.
  app.post("/api/photos/admin/athletes/delete", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib((req.body || {}).bib), email = String((req.body || {}).email || "").trim().toLowerCase();
      if (!bib || !email) return res.status(400).json({ success: false, error: "BIB and email are required." });
      const row = (await pool.query(`SELECT face_id, face_main_id FROM photo_athletes WHERE bib = $1 AND lower(email) = $2`, [bib, email])).rows[0];
      if (!row) return res.status(404).json({ success: false, error: "Entry not found." });
      const others = (await pool.query(`SELECT count(*)::int AS n FROM photo_athletes WHERE bib = $1 AND lower(email) <> $2`, [bib, email])).rows[0].n;
      if (row.face_id || row.face_main_id) {
        const { client, sdk } = rek();
        try {
          const all = row.face_id && row.face_id !== "existing" ? [row.face_id] : [];
          if (!others) { // nobody else uses this BIB, so sweep every face stored under it
            let tokn;
            do {
              const out = await client.send(new sdk.ListFacesCommand({ CollectionId: athColl(), NextToken: tokn, MaxResults: 4096 }));
              (out.Faces || []).forEach(f => { if (f.ExternalImageId === bib) all.push(f.FaceId); });
              tokn = out.NextToken;
            } while (tokn);
          }
          const uniq = [...new Set(all)];
          if (uniq.length) await client.send(new sdk.DeleteFacesCommand({ CollectionId: athColl(), FaceIds: uniq }));
        } catch (e) { if (e.name !== "ResourceNotFoundException") throw e; }
        if (row.face_main_id) { try { await client.send(new sdk.DeleteFacesCommand({ CollectionId: cfg.collection, FaceIds: [row.face_main_id] })); } catch (e) { if (e.name !== "ResourceNotFoundException") throw e; } }
      }
      await pool.query(`DELETE FROM photo_athletes WHERE bib = $1 AND lower(email) = $2`, [bib, email]);
      await pool.query(`DELETE FROM photo_otps WHERE bib = $1 AND lower(email) = $2`, [bib, email]);
      logAct({ bib, email }, "entry_deleted", "by organiser");
      res.json({ success: true });
    } catch (e) { console.error("delete athlete error:", e); res.status(500).json({ success: false, error: "Delete failed." }); }
  });

  // ================= public API =================
  // page-visit counter: the photos page calls this once per page load. Counts views and unique visitors per day (India time); stores only a one-way hash.
  app.post("/api/photos/visit", async (req, res) => {
    try {
      await ready;
      if (limited("visit|" + clientIp(req), 60, 3600000)) return res.json({ success: true });
      const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
      const h = crypto.createHmac("sha256", cfg.tokenSecret).update(clientIp(req) + "|" + String(req.headers["user-agent"] || "") + "|" + day).digest("hex").slice(0, 24);
      const ins = await pool.query(`INSERT INTO photo_visitors (day, h) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [day, h]);
      await pool.query(`INSERT INTO photo_visits (day, views, visitors) VALUES ($1,1,$2) ON CONFLICT (day) DO UPDATE SET views = photo_visits.views + 1, visitors = photo_visits.visitors + $2`, [day, ins.rowCount]);
      res.json({ success: true });
    } catch (e) { res.json({ success: true }); }
  });
  app.get("/api/photos/admin/visits", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    await ready;
    const q = await pool.query(`SELECT to_char(day,'YYYY-MM-DD') AS day, views, visitors FROM photo_visits ORDER BY day DESC LIMIT 60`);
    res.json({ success: true, total_views: q.rows.reduce((a, r) => a + r.views, 0), total_visitor_days: q.rows.reduce((a, r) => a + r.visitors, 0), days: q.rows });
  });

  app.get("/api/photos/config", async (req, res) => {
    try {
      await heatLabels();
      const st = await getSettings();
      const link = st.mode === "link" && st.gallery_url;
      res.json({ success: true, price: cfg.price, configured: !!cfg.bucket || !!link, heats: _heatCache.list, otp: true, packs: PACK_PRICE, max_pick: MAX_PICK, browse: process.env.PHOTOS_ALLOW_BROWSE === "1", mode: link ? "link" : "import", preview_url: link ? (st.preview_url || "") : "" });
    } catch (e) { console.error("photos config error:", e); res.status(500).json({ success: false }); }
  });

  // BIB + mobile -> token with the access level
  app.post("/api/photos/access", async (req, res) => {
    try {
      await ready;
      if (limited("acc|" + clientIp(req), 30, 3600000)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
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
    if (process.env.PHOTOS_ALLOW_BROWSE !== "1") return res.status(403).json({ success: false, error: "Please use selfie search to find your photos." });
    try {
      await ready;
      if (!needBucket(res)) return;
      if (limited("srch|" + clientIp(req), 120, 3600000)) return res.status(429).json({ success: false, error: "Too many searches. Please try again later." });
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
          `SELECT *, count(*) OVER() AS total FROM photos WHERE $1 = ANY(heat_keys) AND bibs && $2 AND NOT COALESCE(hidden,false) ORDER BY taken_at LIMIT $3 OFFSET $4`, [heat, bibs, limit, offset]);
        if (q.rowCount) { mode = "bib"; rows = q.rows; total = +q.rows[0].total; }
      }
      if (!rows) {
        const q = await pool.query(`SELECT *, count(*) OVER() AS total FROM photos WHERE $1 = ANY(heat_keys) AND NOT COALESCE(hidden,false) ORDER BY taken_at LIMIT $2 OFFSET $3`, [heat, limit, offset]);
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
      const ftok = tokenFrom(req);
      if (!ftok || !ftok.email) return res.status(401).json({ success: false, error: "Please verify your BIB number and email first." });
      if (limited("face|" + clientIp(req), 40, 3600000)) return res.status(429).json({ success: false, error: "Too many selfie searches. Please try again in an hour." });
      const b = req.body || {};
      if (b.consent !== true) return res.status(400).json({ success: false, error: "Please tick the consent box to search with your selfie." });
      const m = String(b.image || "").match(/^data:image\/(jpeg|jpg|png);base64,(.+)$/);
      if (!m) return res.status(400).json({ success: false, error: "Please upload a JPG or PNG selfie." });
      const bytes = Buffer.from(m[2], "base64");
      if (bytes.length > 5 * 1024 * 1024) return res.status(400).json({ success: false, error: "That image is too large. Please use a selfie under 5 MB." });
      const level = levelOf(ftok);
      const { client, sdk } = rek();

      // ---- tie this face to this BIB + email; refuse any other face ----
      const ath = await pool.query(`SELECT face_id, face_main_id FROM photo_athletes WHERE bib = $1 AND email = $2`, [ftok.bib, ftok.email]);
      if (!ath.rowCount) return res.status(401).json({ success: false, error: "Please verify your BIB number and email first." });
      if (ath.rows[0].face_id && ath.rows[0].face_main_id) return res.status(403).json({ success: false, already: true, error: "Your face is already registered, so your photos load automatically. Selfie search is not available again. Contact india@deadlydozen.in to reset it." });
      const ensureAth = async () => {
        try { await client.send(new sdk.CreateCollectionCommand({ CollectionId: athColl() })); }
        catch (e) { if (e.name !== "ResourceAlreadyExistsException") throw e; }
      };
      const searchAth = async () => {
        try { return await client.send(new sdk.SearchFacesByImageCommand({ CollectionId: athColl(), Image: { Bytes: bytes }, FaceMatchThreshold: Math.max(cfg.threshold, 90), MaxFaces: 5, QualityFilter: "AUTO" })); }
        catch (e) {
          if (e.name === "ResourceNotFoundException") { await ensureAth(); return { FaceMatches: [] }; }
          if (/no faces|InvalidParameter/i.test(String(e.name) + String(e.message))) { const er = new Error("noface"); er.noface = true; throw er; }
          throw e;
        }
      };
      try {
        const mine = await searchAth();
        const owners = (mine.FaceMatches || []).map(f => f.Face && f.Face.ExternalImageId).filter(Boolean);
        if (ath.rows[0].face_id) {
          if (!owners.includes(ftok.bib)) { logAct(ftok, "face_rejected", "does not match registered face"); return res.status(403).json({ success: false, error: "This selfie does not match the face registered for this BIB number." }); }
        } else {
          if (owners.some(o => o !== ftok.bib)) { logAct(ftok, "face_rejected", "face already registered to BIB " + [...new Set(owners.filter(o => o !== ftok.bib))].join(", ")); return res.status(409).json({ success: false, error: "This face is already registered to another BIB number. Please contact india@deadlydozen.in." }); }
          if (!owners.includes(ftok.bib)) {
            const idx = await client.send(new sdk.IndexFacesCommand({ CollectionId: athColl(), Image: { Bytes: bytes }, ExternalImageId: ftok.bib, MaxFaces: 1, QualityFilter: "AUTO" }));
            const rec = idx.FaceRecords && idx.FaceRecords[0];
            if (!rec) return res.status(422).json({ success: false, error: "We could not find a clear face in that selfie. Please use a well-lit, front-facing photo." });
            await pool.query(`UPDATE photo_athletes SET face_id = $3, face_at = now() WHERE bib = $1 AND email = $2`, [ftok.bib, ftok.email, rec.Face.FaceId]);
            logAct(ftok, "face_registered", rec.Face.FaceId);
          } else {
            await pool.query(`UPDATE photo_athletes SET face_id = COALESCE(face_id, 'existing'), face_at = COALESCE(face_at, now()) WHERE bib = $1 AND email = $2`, [ftok.bib, ftok.email]);
          }
        }
      } catch (e) {
        if (e.noface) return res.status(422).json({ success: false, error: "We could not find a clear face in that selfie. Please use a well-lit, front-facing photo." });
        throw e;
      }

      // keep the face inside the photo collection so later visits load photos with no selfie
      if (!ath.rows[0].face_main_id) {
        try {
          const im = await client.send(new sdk.IndexFacesCommand({ CollectionId: cfg.collection, Image: { Bytes: bytes }, ExternalImageId: "ath:" + ftok.bib, MaxFaces: 1, QualityFilter: "AUTO" }));
          const rec = im.FaceRecords && im.FaceRecords[0];
          if (rec) await pool.query(`UPDATE photo_athletes SET face_main_id = $3 WHERE bib = $1 AND email = $2`, [ftok.bib, ftok.email, rec.Face.FaceId]);
        } catch (e) { if (e.name === "ResourceNotFoundException") console.error("photo collection missing – import photos first"); else throw e; }
      }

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
      if (!ids.size) return res.json({ success: true, mode: "face", total: 0, photos: [], level, message: "No matching photos yet. More photos are being added – please check again later." });
      const list = [...ids.keys()].slice(0, MAX_RESULTS);
      const q = await pool.query(`SELECT * FROM photos WHERE id = ANY($1) AND NOT COALESCE(hidden,false) ORDER BY taken_at`, [list]);
      logAct(ftok, "face_search", q.rowCount + " photos");
      res.json({ success: true, mode: "face", total: q.rowCount, level, credits: await creditsOf(ftok.bib), grant: await grantOf(ftok.bib), photos: await shape(q.rows, level, await picksOf(ftok.bib)) });
    } catch (e) { console.error("face search error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  // Returning athlete: load photos from the stored face (no selfie needed)
  app.get("/api/photos/my", async (req, res) => {
    try {
      await ready;
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      if (!tok || !tok.email) return res.status(401).json({ success: false, error: "Please verify your BIB number and email first." });
      const a = await pool.query(`SELECT face_main_id FROM photo_athletes WHERE bib = $1 AND email = $2`, [tok.bib, tok.email]);
      if (!a.rowCount) return res.status(401).json({ success: false, error: "Please verify your BIB number and email first." });
      if (!a.rows[0].face_main_id) return res.json({ success: true, needs_selfie: true, photos: [], total: 0 });
      const { client, sdk } = rek();
      const level = levelOf(tok), ids = new Set();
      try {
        const out = await client.send(new sdk.SearchFacesCommand({ CollectionId: cfg.collection, FaceId: a.rows[0].face_main_id, FaceMatchThreshold: cfg.threshold, MaxFaces: 4096 }));
        (out.FaceMatches || []).forEach(f => { const id = f.Face && f.Face.ExternalImageId; if (id && !/^ath:/.test(id)) ids.add(id); });
      } catch (e) {
        if (e.name === "InvalidParameterException" || e.name === "ResourceNotFoundException") return res.json({ success: true, needs_selfie: false, mode: "face", photos: [], total: 0, level, message: "No matching photos yet. More photos are being added – please check again later." });
        throw e;
      }
      if (!ids.size) return res.json({ success: true, mode: "face", total: 0, photos: [], level, message: "No matching photos yet. More photos are being added – please check again later." });
      const q = await pool.query(`SELECT * FROM photos WHERE id = ANY($1) AND NOT COALESCE(hidden,false) ORDER BY taken_at`, [[...ids].slice(0, MAX_RESULTS)]);
      logAct(tok, "my_photos", q.rowCount + " photos");
      res.json({ success: true, mode: "face", total: q.rowCount, level, credits: await creditsOf(tok.bib), grant: await grantOf(tok.bib), photos: await shape(q.rows, level, await picksOf(tok.bib)) });
    } catch (e) { console.error("my photos error:", e); res.status(500).json({ success: false, error: "Server error. Please try again." }); }
  });

  // Photos where this athlete's BIB number was read
  app.get("/api/photos/mine", async (req, res) => {
    if (process.env.PHOTOS_ALLOW_BROWSE !== "1") return res.status(403).json({ success: false, error: "Please use selfie search to find your photos." });
    try {
      await ready;
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      if (!tok) return res.status(401).json({ success: false, error: "Please unlock with your BIB number first." });
      const { limit, offset } = pageOf(req);
      const q = await pool.query(`SELECT *, count(*) OVER() AS total FROM photos WHERE bibs && ARRAY[$1]::text[] AND NOT COALESCE(hidden,false) ORDER BY taken_at LIMIT $2 OFFSET $3`, [String(tok.bib).toUpperCase(), limit, offset]);
      const level = levelOf(tok);
      res.json({ success: true, mode: "bib", total: q.rows.length ? +q.rows[0].total : 0, level, credits: await creditsOf(tok.bib), grant: await grantOf(tok.bib), photos: await shape(q.rows, level, await picksOf(tok.bib)) });
    } catch (e) { console.error("photos mine error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });

  // ---------- payment ----------
  app.post("/api/photos/pay/order", async (req, res) => {
    try {
      await ready;
      const tok = readToken((req.body || {}).token);
      if (!tok) return res.status(401).json({ success: false, error: "Please unlock with your BIB number first." });
      if (await isPaid(tok.bib)) return res.status(409).json({ success: false, error: "This BIB already has full HD access." });
      // free photos (complimentary allowance): choose up to what is left, no payment
      {
        const b0 = req.body || {}, w0 = Array.isArray(b0.ids) ? [...new Set(b0.ids.map(x => String(x).slice(0, 64)).filter(Boolean))] : [];
        if (w0.length && !parseInt(b0.pack, 10)) {
          const left = await creditsOf(tok.bib);
          if (left > 0) {
            if (w0.length !== left) return res.status(400).json({ success: false, error: "Please choose exactly " + left + " photo" + (left > 1 ? "s" : "") + " (you have chosen " + w0.length + ")." });
            const have0 = await picksOf(tok.bib), ids0 = w0.filter(i => !have0.has(i));
            if (ids0.length !== w0.length) return res.status(400).json({ success: false, error: "You already own some of these photos. Please choose others." });
            const ex0 = await pool.query(`SELECT id FROM photos WHERE id = ANY($1)`, [ids0]);
            if (ex0.rowCount !== ids0.length) return res.status(400).json({ success: false, error: "Some selected photos were not found." });
            for (const id of ids0) await pool.query(`INSERT INTO photo_picks (bib, photo_id, order_id) VALUES ($1,$2,'grant') ON CONFLICT DO NOTHING`, [tok.bib, id]);
            // one shot: choosing is finished for good (an admin can reopen it)
            await pool.query(`UPDATE photo_grants SET used_at = now() WHERE bib = $1`, [tok.bib]);
            logAct(tok, "free_photos", ids0.length + " photos");
            return res.json({ success: true, redeemed: ids0.length, credits: 0, finished: true });
          }
        }
        if (await grantOf(tok.bib)) return res.status(403).json({ success: false, error: "Your access includes free photos only. Your selection is complete." });
      }
      if (!rzp.keyId || !rzp.secret) return res.status(503).json({ success: false, error: "payments_not_configured" });
      if (limited("ord|" + tok.bib, 30, 3600000)) return res.status(429).json({ success: false, error: "Too many payment attempts. Please try again in a while." });
      // body.pack = 5 or 10 plus body.ids = exactly that many photos -> separate pack purchase. No pack -> the full bundle.
      let kind = "bundle", pickIds = null, amountPaise = cfg.price * 100, packSize = 0;
      const body = req.body || {};
      const want = Array.isArray(body.ids) ? [...new Set(body.ids.map(x => String(x).slice(0, 64)).filter(Boolean))] : [];
      const packN = parseInt(body.pack, 10);
      if (packN && ![5, 10, 15].includes(packN)) return res.status(400).json({ success: false, error: "Please choose a pack of 5 or 10 photos." });
      if (packN && !want.length) return res.status(400).json({ success: false, error: "Please select your photos first." });
      if (want.length) {
        // tick 5, 10 or both: exactly 5, 10 or 15 photos, one payment at the sum of the pack prices. No partial packs.
        const n = want.length;
        if (![5, 10, 15].includes(n)) return res.status(400).json({ success: false, error: "Please select exactly 5, 10 or 15 photos." });
        if (packN && packN !== n) return res.status(400).json({ success: false, error: "Please select exactly " + packN + " photos for your choice." });
        const price = n === 15 ? PACK_PRICE[5] + PACK_PRICE[10] : PACK_PRICE[n];
        const have = await picksOf(tok.bib);
        const ids = want.filter(i => !have.has(i));
        if (ids.length !== n) return res.status(400).json({ success: false, error: "You already own some of these photos. Please choose others." });
        const ex = await pool.query(`SELECT id FROM photos WHERE id = ANY($1)`, [ids]);
        if (ex.rowCount !== ids.length) return res.status(400).json({ success: false, error: "Some selected photos were not found." });
        amountPaise = price * 100; packSize = n;
        kind = "pack"; pickIds = ids.join(",");
      }
      // no packN: the full bundle at the normal price (packs bought earlier are not deducted)
      const auth = Buffer.from(rzp.keyId + ":" + rzp.secret).toString("base64");
      const r = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST", headers: { Authorization: "Basic " + auth, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt: ("ph_" + tok.bib + "_" + Date.now()).slice(0, 40), notes: { kind: kind === "pack" ? "photo-pack" : "photos", bib: tok.bib } })
      });
      const order = await r.json();
      if (!r.ok) { console.error("photo order error:", order); return res.status(502).json({ success: false, error: "Could not start payment." }); }
      const ath = await pool.query(`SELECT phone FROM wave_phones WHERE upper(replace(bib,' ','')) = $1 LIMIT 1`, [tok.bib]);
      await pool.query(`INSERT INTO photo_orders (order_id, bib, phone, amount, email, kind, pick_ids, credits) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [order.id, tok.bib, ath.rows[0] ? ath.rows[0].phone : null, order.amount, tok.email || null, kind, pickIds, packSize || null]);
      res.json({ success: true, key_id: rzp.keyId, order_id: order.id, amount: order.amount, bib: tok.bib, kind, count: pickIds ? pickIds.split(",").length : 0, pack_size: packSize });
    } catch (e) { console.error("photos pay order error:", e); res.status(500).json({ success: false, error: "Server error starting payment." }); }
  });

  app.post("/api/photos/pay/verify", async (req, res) => {
    try {
      if (!rzp.secret) return res.status(503).json({ success: false, error: "payments_not_configured" });
      const b = req.body || {};
      const expected = crypto.createHmac("sha256", rzp.secret).update(b.razorpay_order_id + "|" + b.razorpay_payment_id).digest("hex");
      if (!b.razorpay_signature || expected !== b.razorpay_signature) return res.status(400).json({ success: false, error: "Payment verification failed." });
      await markPaid(b.razorpay_order_id, b.razorpay_payment_id, null);
      const o = await pool.query(`SELECT bib, email, kind, pick_ids FROM photo_orders WHERE order_id = $1 AND status = 'paid'`, [b.razorpay_order_id]);
      if (!o.rowCount) return res.status(404).json({ success: false, error: "Order not found." });
      if (o.rows[0].kind === "pack") {
        const full = await isPaid(o.rows[0].bib);
        return res.json({ success: true, token: signToken({ bib: o.rows[0].bib, email: o.rows[0].email || undefined, lvl: full ? "paid" : "preview" }), level: full ? "paid" : "preview", unlocked: String(o.rows[0].pick_ids || "").split(",").filter(Boolean).length, credits: await creditsOf(o.rows[0].bib) });
      }
      res.json({ success: true, token: signToken({ bib: o.rows[0].bib, email: o.rows[0].email || undefined, lvl: "paid" }), level: "paid" });
    } catch (e) { console.error("photos pay verify error:", e); res.status(500).json({ success: false, error: "Server error verifying payment." }); }
  });

  // ---------- downloads (paid tokens only) ----------
  app.get("/api/photos/download/:id", async (req, res) => {
    try {
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      const pid = String(req.params.id).slice(0, 64);
      if (!tok || (tok.lvl !== "paid" && !(await picksOf(tok.bib)).has(pid))) return res.status(403).json({ success: false, error: "Downloads are available after payment." });
      const q = await pool.query(`SELECT hd_key FROM photos WHERE id = $1`, [pid]);
      if (!q.rowCount) return res.status(404).json({ success: false, error: "Photo not found." });
      logAct(tok, "download", req.params.id);
      const url = await sign(q.rows[0].hd_key, 300, { ResponseContentDisposition: 'attachment; filename="deadly-dozen-' + req.params.id + '.jpg"' });
      res.redirect(302, url);
    } catch (e) { console.error("photos download error:", e); res.status(500).json({ success: false }); }
  });

  // Download many photos as one ZIP (streamed – JPEGs are already compressed, so ZIP level 0)
  app.get("/api/photos/zip", async (req, res) => {
    try {
      if (!needBucket(res)) return;
      const tok = tokenFrom(req);
      if (!tok) return res.status(403).json({ success: false, error: "Downloads are available after payment." });
      let ids = String(req.query.ids || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, MAX_RESULTS);
      if (tok.lvl !== "paid" && limited("zip|" + tok.bib, 6, 86400000)) return res.status(429).json({ success: false, error: "ZIP download limit reached for today. You can still download photos one by one, or try the ZIP again tomorrow." });
      if (tok.lvl !== "paid") { const own = await picksOf(tok.bib); ids = ids.filter(i => own.has(i)); if (!ids.length) return res.status(403).json({ success: false, error: "Downloads are available after payment." }); }
      if (!ids.length) return res.status(400).json({ success: false, error: "No photos selected." });
      const q = await pool.query(`SELECT id, hd_key FROM photos WHERE id = ANY($1) ORDER BY taken_at`, [ids]);
      logAct(tok, "zip", ids.length + " photos");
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

  // organiser (read-only): what did this BIB buy/choose, what was downloaded, and do any chosen photos point at the same file?
  app.get("/api/photos/admin/picks", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib(req.query.bib);
      if (!bib) return res.status(400).json({ success: false, error: "bib required" });
      const base = k => String(k || "").split("/").pop().toLowerCase();
      const p = await pool.query(`SELECT k.photo_id, k.order_id, k.created_at AS picked_at, p.hd_key, p.preview_key, p.width, p.height, p.taken_at
        FROM photo_picks k LEFT JOIN photos p ON p.id = k.photo_id WHERE k.bib = $1 ORDER BY k.created_at, k.photo_id`, [bib]);
      const keys = [...new Set(p.rows.map(r => r.hd_key).filter(Boolean))];
      const names = [...new Set(p.rows.map(r => base(r.hd_key)).filter(Boolean))];
      const same = keys.length ? (await pool.query(`SELECT id, hd_key FROM photos WHERE hd_key = ANY($1)`, [keys])).rows : [];
      const sameByKey = {}; same.forEach(r => { (sameByKey[r.hd_key] = sameByKey[r.hd_key] || []).push(r.id); });
      const sameName = names.length ? (await pool.query(`SELECT id, hd_key FROM photos WHERE lower(regexp_replace(hd_key, '^.*/', '')) = ANY($1)`, [names])).rows : [];
      const byName = {}; sameName.forEach(r => { (byName[base(r.hd_key)] = byName[base(r.hd_key)] || []).push(r.id + " (" + r.hd_key + ")"); });
      const picks = p.rows.map(r => ({ photo_id: r.photo_id, order_id: r.order_id, picked_at: r.picked_at, hd_key: r.hd_key, size: r.width && r.height ? r.width + "x" + r.height : null, same_hd_key_as: (sameByKey[r.hd_key] || []).filter(x => x !== r.photo_id), same_file_name_as: (byName[base(r.hd_key)] || []).filter(x => x.split(" ")[0] !== r.photo_id) }));
      const dups = {}; picks.forEach(r => { if (r.hd_key) dups[r.hd_key] = (dups[r.hd_key] || 0) + 1; });
      const dl = await pool.query(`SELECT action, detail, at FROM photo_activity WHERE bib = $1 AND action IN ('download','zip') ORDER BY at`, [bib]);
      res.json({ success: true, bib, picks_count: picks.length, picks_sharing_one_file: Object.values(dups).filter(n => n > 1).length, picks, downloads: dl.rows });
    } catch (e) { console.error("picks diag error:", e); res.status(500).json({ success: false, error: "Server error" }); }
  });

  // ================= email allowlist (organiser) =================
  // POST {password, rows:[{bib,email}], replace?:true}  -> load/add allowed emails. replace=true clears the list first.
  app.post("/api/photos/admin/allowlist", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {}, rows = Array.isArray(b.rows) ? b.rows : [];
      const clean = [], bad = [];
      for (const r of rows) {
        const bib = normBib(r && r.bib), email = String((r && r.email) || "").trim().toLowerCase().slice(0, 254);
        if (bib && emailOk(email)) clean.push([bib, email]); else bad.push(String((r && r.bib) || "?"));
      }
      if (b.replace) await pool.query(`DELETE FROM photo_allowed_emails`);
      for (const [bib, email] of clean) await pool.query(`INSERT INTO photo_allowed_emails (bib, email) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [bib, email]);
      const c = await pool.query(`SELECT count(*)::int AS rows, count(DISTINCT bib)::int AS bibs FROM photo_allowed_emails`);
      res.json({ success: true, added: clean.length, skipped_bad: bad, total_rows: c.rows[0].rows, total_bibs: c.rows[0].bibs });
    } catch (e) { console.error("allowlist error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });

  // GET ?password=&bib=070002 -> allowed emails for one BIB (no bib: counts only)
  app.get("/api/photos/admin/allowlist", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib(req.query.bib);
      if (!bib) { const c = await pool.query(`SELECT count(*)::int AS rows, count(DISTINCT bib)::int AS bibs FROM photo_allowed_emails`); return res.json({ success: true, total_rows: c.rows[0].rows, total_bibs: c.rows[0].bibs }); }
      const q = await pool.query(`SELECT email FROM photo_allowed_emails WHERE bib = $1 ORDER BY added_at`, [bib]);
      res.json({ success: true, bib, emails: q.rows.map(x => x.email), restricted: q.rowCount > 0 });
    } catch (e) { console.error("allowlist get error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });

  // ---------- complimentary photos (volunteers, judges, supporters) ----------
  // POST {password, allowance?:25, dry_run?, rows:[{name,email,group,bib?}]}  rows without a bib get VOL001 / JDG001 / SUP001 / GST001 ...
  app.post("/api/photos/admin/grants", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {}, rows = Array.isArray(b.rows) ? b.rows.slice(0, 500) : [];
      const allowance = Math.min(Math.max(parseInt(b.allowance, 10) || 25, 1), 200);
      const PREFIX = g => /judge/i.test(g) ? "JDG" : /volunteer/i.test(g) ? "VOL" : /support|sponsor/i.test(g) ? "SUP" : "GST";
      const out = [], bad = [], next = {};
      for (const r of rows) {
        const email = String((r && r.email) || "").trim().toLowerCase().slice(0, 254), name = String((r && r.name) || "").trim().slice(0, 80), grp = String((r && r.group) || "").trim().toLowerCase().slice(0, 30);
        if (!emailOk(email)) { bad.push(name || email || "?"); continue; }
        let bib = normBib(r && r.bib), source = bib ? "given" : "new";
        if (!bib) {
          const ex = await pool.query(`SELECT g.bib FROM photo_grants g JOIN photo_allowed_emails a ON a.bib = g.bib WHERE a.email = $1 AND g.bib ~ '^(JDG|VOL|SUP|GST)[0-9]+$' LIMIT 1`, [email]);
          if (ex.rowCount) { bib = ex.rows[0].bib; source = "existing"; }
          else {
            const pre = PREFIX(grp);
            if (next[pre] === undefined) { const m = await pool.query(`SELECT coalesce(max(substring(bib from 4)::int),0)::int AS n FROM photo_grants WHERE bib ~ $1`, ["^" + pre + "[0-9]+$"]); next[pre] = m.rows[0].n; }
            next[pre]++; bib = pre + String(next[pre]).padStart(3, "0");
          }
        }
        out.push({ name, email, group: grp, bib, source });
        if (b.dry_run) continue;
        await pool.query(`INSERT INTO photo_allowed_emails (bib, email) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [bib, email]);
        await pool.query(`INSERT INTO photo_grants (bib, allowance, grp, name, email) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (bib) DO UPDATE SET allowance = EXCLUDED.allowance, grp = coalesce(nullif(EXCLUDED.grp,''), photo_grants.grp), name = coalesce(nullif(EXCLUDED.name,''), photo_grants.name), email = EXCLUDED.email`, [bib, allowance, grp, name, email]);
      }
      res.json({ success: true, dry_run: !!b.dry_run, allowance, loaded: out.length, skipped_bad: bad, rows: out });
    } catch (e) { console.error("grants error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });
  app.get("/api/photos/admin/grants", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const q = await pool.query(`SELECT g.bib, g.name, g.grp, g.allowance,
        (SELECT count(*)::int FROM photo_picks p WHERE p.bib = g.bib AND p.order_id = 'grant') AS used, (g.used_at IS NOT NULL) AS finished, g.email AS invite_email, g.invited_at, g.invite_error,
        (SELECT string_agg(email, ', ') FROM photo_allowed_emails a WHERE a.bib = g.bib) AS emails,
        (SELECT bool_or(verified_at IS NOT NULL) FROM photo_athletes t WHERE t.bib = g.bib) AS logged_in,
        (SELECT bool_or(face_main_id IS NOT NULL) FROM photo_athletes t WHERE t.bib = g.bib) AS face
        FROM photo_grants g ORDER BY g.grp, g.bib`);
      res.json({ success: true, total: q.rowCount, photos_used: q.rows.reduce((a, r) => a + r.used, 0), rows: q.rows });
    } catch (e) { console.error("grants list error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });
  // POST {password, bib} -> lets the person choose again (clears "finished"); photos already unlocked stay
  app.post("/api/photos/admin/grants/reopen", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib((req.body || {}).bib);
      const d = await pool.query(`UPDATE photo_grants SET used_at = NULL WHERE bib = $1`, [bib]);
      res.json({ success: true, bib, reopened: d.rowCount });
    } catch (e) { console.error("grants reopen error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });
  // POST {password, bib, name?, group?, email?, allowance?} -> edits one person. A new email replaces the old one (face + photos stay linked) and the person shows as "not invited" again.
  app.post("/api/photos/admin/grants/edit", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {}, bib = normBib(b.bib);
      const g = bib ? (await pool.query(`SELECT * FROM photo_grants WHERE bib = $1`, [bib])).rows[0] : null;
      if (!g) return res.status(404).json({ success: false, error: "That person is not in the free list." });
      const name = b.name === undefined ? g.name : String(b.name || "").trim().slice(0, 80);
      const grp = b.group === undefined ? g.grp : String(b.group || "").trim().toLowerCase().slice(0, 30);
      let allowance = g.allowance;
      if (b.allowance !== undefined && b.allowance !== "") {
        allowance = parseInt(b.allowance, 10);
        if (!(allowance >= 1 && allowance <= 200)) return res.status(400).json({ success: false, error: "Free photos must be between 1 and 200." });
        const used = (await pool.query(`SELECT count(*)::int AS n FROM photo_picks WHERE bib = $1 AND order_id = 'grant'`, [bib])).rows[0].n;
        if (allowance < used) return res.status(400).json({ success: false, error: "This person has already unlocked " + used + " free photos, so the number cannot be lower than that." });
      }
      const oldE = String(g.email || "").trim().toLowerCase();
      let newE = oldE, emailChanged = false;
      if (b.email !== undefined && String(b.email).trim()) {
        newE = String(b.email).trim().toLowerCase().slice(0, 254);
        if (!emailOk(newE)) return res.status(400).json({ success: false, error: "Enter a valid email." });
        emailChanged = newE !== oldE;
      }
      if (emailChanged) {
        const clash = await pool.query(`SELECT 1 FROM photo_grants WHERE lower(email) = $1 AND bib <> $2 AND bib ~ '^(JDG|VOL|SUP|GST)[0-9]+$' LIMIT 1`, [newE, bib]);
        if (clash.rowCount && /^(JDG|VOL|SUP|GST)[0-9]+$/.test(bib)) return res.status(400).json({ success: false, error: "That email already belongs to another person in the free list." });
        if (oldE) await pool.query(`DELETE FROM photo_allowed_emails WHERE bib = $1 AND lower(email) = $2`, [bib, oldE]);
        await pool.query(`INSERT INTO photo_allowed_emails (bib, email) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [bib, newE]);
        if (oldE) {
          const has = await pool.query(`SELECT 1 FROM photo_athletes WHERE bib = $1 AND lower(email) = $2`, [bib, newE]);
          if (!has.rowCount) {
            await pool.query(`UPDATE photo_athletes SET email = $3 WHERE bib = $1 AND lower(email) = $2`, [bib, oldE, newE]);
            await pool.query(`UPDATE photo_activity SET email = $3 WHERE bib = $1 AND lower(email) = $2`, [bib, oldE, newE]);
          }
        }
      }
      await pool.query(`UPDATE photo_grants SET name = $2, grp = $3, allowance = $4, email = $5, invited_at = CASE WHEN $6 THEN NULL ELSE invited_at END, invite_error = CASE WHEN $6 THEN NULL ELSE invite_error END WHERE bib = $1`, [bib, name, grp, allowance, newE, emailChanged]);
      res.json({ success: true, bib, email_changed: emailChanged });
    } catch (e) { console.error("grants edit error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });
  // POST {password, bib} -> deletes the person from the free list. For a generated ID (JDG001...) everything about it is removed (login, face, free photos);
  // for a real race BIB only the free allowance and the free photos are removed.
  app.post("/api/photos/admin/grants/delete", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib((req.body || {}).bib);
      if (!bib) return res.status(400).json({ success: false, error: "bib required" });
      const g = (await pool.query(`SELECT bib FROM photo_grants WHERE bib = $1`, [bib])).rows[0];
      if (!g) return res.status(404).json({ success: false, error: "That person is not in the free list." });
      const gen = /^(JDG|VOL|SUP|GST)[0-9]+$/.test(bib);
      const picks = (await pool.query(`DELETE FROM photo_picks WHERE bib = $1 AND order_id = 'grant'`, [bib])).rowCount;
      await pool.query(`DELETE FROM photo_grants WHERE bib = $1`, [bib]);
      if (gen) {
        await pool.query(`DELETE FROM photo_allowed_emails WHERE bib = $1`, [bib]);
        await pool.query(`DELETE FROM photo_athletes WHERE bib = $1`, [bib]);
      }
      res.json({ success: true, bib, deleted: true, generated_id: gen, free_photos_removed: picks });
    } catch (e) { console.error("grants delete error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });
  const escH = x => String(x == null ? "" : x).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function inviteMail(g) {
    const role = /judge/i.test(g.grp || "") ? "judge" : /volunteer/i.test(g.grp || "") ? "volunteer" : /support|sponsor/i.test(g.grp || "") ? "supporter" : "guest";
    const name = escH((g.name || "").trim().split(/\s+/)[0] || "there"), n = g.allowance || 25, link = escH(pageUrl());
    const subject = "Your free Deadly Dozen India race photos";
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px;font-size:15px;line-height:1.5;color:#222">
<p>Hi ${name},</p>
<p>Thank you for being part of Deadly Dozen India as a ${role}. As a thank-you, you can choose <b>${n} race photos for free</b>, in full HD with no watermark.</p>
<p><b>How to get them</b></p>
<ol>
<li>Open the photos page: <a href="${link}">${link}</a></li>
<li>Enter your ID <b>${escH(g.bib)}</b> and this email address (<b>${escH(g.email)}</b>). We'll send you a 6-digit code.</li>
<li>Take a one-time selfie so we can find the photos you appear in.</li>
<li>Choose <b>exactly ${n} photos</b> and press <b>Finish</b>. You can do this only once, so choose carefully.</li>
<li>Download your photos one by one, or all together as a ZIP.</li>
</ol>
<p><b>Important information</b></p>
<ul>
<li>Photos will be available until <b>31 January 2027</b>. Please download your favourite moments before the deadline.</li>
<li>If we find fewer than ${n} photos of you, write to us and we'll unlock them for you.</li>
</ul>
<p>Thank you again,<br>Deadly Dozen India Team</p></div>`;
    return { subject, html };
  }
  // POST {password, mode:"preview"|"test"|"pending"|"all"|"bibs", bibs?:[..], test_to?}
  app.post("/api/photos/admin/grants/invite", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {}, mode = String(b.mode || "preview");
      let where = "email IS NOT NULL", args = [];
      if (mode === "pending") where += " AND invited_at IS NULL";
      if (mode === "bibs") { where += " AND bib = ANY($1)"; args = [(Array.isArray(b.bibs) ? b.bibs : []).map(normBib).filter(Boolean)]; }
      const q = await pool.query(`SELECT bib, name, grp, allowance, email FROM photo_grants WHERE ${where} ORDER BY grp, bib LIMIT 100`, args);
      if (!q.rowCount) return res.json({ success: true, mode, sent: 0, failed: 0, rows: [], message: "Nobody to send to." });
      if (mode === "preview") { const m = inviteMail(q.rows[0]); return res.json({ success: true, mode, subject: m.subject, html: m.html, example_for: q.rows[0].bib, will_send_to: q.rowCount }); }
      if (mode === "test") {
        const to = String(b.test_to || "").trim().toLowerCase();
        if (!emailOk(to)) return res.status(400).json({ success: false, error: "Enter a valid email to send the test to." });
        const m = inviteMail(q.rows[0]);
        await sendMailRaw(to, "[TEST] " + m.subject, m.html);
        return res.json({ success: true, mode, sent: 1, failed: 0, to });
      }
      const out = []; let sent = 0, failed = 0;
      for (const g of q.rows) {
        const m = inviteMail(g);
        try {
          await sendMailRaw(g.email, m.subject, m.html);
          await pool.query(`UPDATE photo_grants SET invited_at = now(), invite_error = NULL WHERE bib = $1`, [g.bib]); sent++; out.push({ bib: g.bib, ok: true });
        } catch (e) {
          await pool.query(`UPDATE photo_grants SET invite_error = $2 WHERE bib = $1`, [g.bib, String(e.message || e).slice(0, 200)]); failed++; out.push({ bib: g.bib, ok: false, error: String(e.message || e).slice(0, 120) });
        }
        await new Promise(r => setTimeout(r, 250));
      }
      res.json({ success: true, mode, sent, failed, rows: out, more: q.rowCount === 100 });
    } catch (e) { console.error("grants invite error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });
  // POST {password, bib, remove_photos?:true} -> takes the free allowance away (and locks the free photos again if asked)
  app.post("/api/photos/admin/grants/revoke", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const bib = normBib((req.body || {}).bib);
      if (!bib) return res.status(400).json({ success: false, error: "bib required" });
      const d = await pool.query(`DELETE FROM photo_grants WHERE bib = $1`, [bib]);
      let locked = 0;
      if ((req.body || {}).remove_photos) locked = (await pool.query(`DELETE FROM photo_picks WHERE bib = $1 AND order_id = 'grant'`, [bib])).rowCount;
      res.json({ success: true, bib, revoked: d.rowCount, photos_locked_again: locked });
    } catch (e) { console.error("grants revoke error:", e); res.status(500).json({ success: false, error: "Server error." }); }
  });

  // POST {password, bib, old_email?, new_email}
  //  - with old_email: replaces it by new_email (allowlist, and the verified athlete entry keeps its face + photos)
  //  - without old_email: adds new_email as an extra allowed email for the BIB
  //  - {bib, remove_email}: removes an allowed email
  app.post("/api/photos/admin/allowlist/change", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {}, bib = normBib(b.bib);
      const low = v => String(v || "").trim().toLowerCase().slice(0, 254);
      const oldE = low(b.old_email), newE = low(b.new_email), rem = low(b.remove_email);
      if (!bib) return res.status(400).json({ success: false, error: "Enter a BIB." });
      if (rem) {
        const d = await pool.query(`DELETE FROM photo_allowed_emails WHERE bib = $1 AND lower(email) = $2`, [bib, rem]);
        return res.json({ success: true, removed: d.rowCount });
      }
      if (!emailOk(newE)) return res.status(400).json({ success: false, error: "Enter a valid new email." });
      if (oldE) await pool.query(`DELETE FROM photo_allowed_emails WHERE bib = $1 AND lower(email) = $2`, [bib, oldE]);
      await pool.query(`INSERT INTO photo_allowed_emails (bib, email) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [bib, newE]);
      let moved = 0;
      if (oldE && oldE !== newE) {
        const has = await pool.query(`SELECT 1 FROM photo_athletes WHERE bib = $1 AND lower(email) = $2`, [bib, newE]);
        if (!has.rowCount) {
          const u = await pool.query(`UPDATE photo_athletes SET email = $3 WHERE bib = $1 AND lower(email) = $2`, [bib, oldE, newE]);
          moved = u.rowCount;
          await pool.query(`UPDATE photo_activity SET email = $3 WHERE bib = $1 AND lower(email) = $2`, [bib, oldE, newE]);
        }
      }
      const q = await pool.query(`SELECT email FROM photo_allowed_emails WHERE bib = $1 ORDER BY added_at`, [bib]);
      res.json({ success: true, bib, emails: q.rows.map(x => x.email), athlete_entry_moved: moved });
    } catch (e) { console.error("allowlist change error:", e); res.status(500).json({ success: false, error: "Server error." }); }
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
      pool.query(`SELECT count(*) FILTER (WHERE NOT COALESCE(hidden,false))::int AS n, count(*) FILTER (WHERE NOT COALESCE(hidden,false) AND cardinality(bibs) > 0)::int AS with_bibs, count(*) FILTER (WHERE NOT COALESCE(hidden,false) AND cardinality(heat_keys) > 0)::int AS with_heat, count(*) FILTER (WHERE COALESCE(hidden,false))::int AS hidden FROM photos`),
      pool.query(`SELECT count(*)::int AS n FROM photo_paid_bibs`),
      pool.query(`SELECT count(*) FILTER (WHERE status='paid')::int AS paid, count(*) FILTER (WHERE status<>'paid')::int AS pending, coalesce(sum(amount) FILTER (WHERE status='paid'),0)::int AS paise, count(*) FILTER (WHERE status='paid' AND coalesce(kind,'bundle')='bundle')::int AS bundle_paid, coalesce(sum(amount) FILTER (WHERE status='paid' AND coalesce(kind,'bundle')='bundle'),0)::int AS bundle_paise, count(*) FILTER (WHERE status='paid' AND kind='pack' AND amount > 0)::int AS pack_paid, coalesce(sum(amount) FILTER (WHERE status='paid' AND kind='pack'),0)::int AS pack_paise, coalesce(sum(credits) FILTER (WHERE status='paid' AND kind='pack'),0)::int AS pack_photos, count(DISTINCT bib) FILTER (WHERE status='paid' AND kind='pack' AND amount > 0)::int AS pack_buyers FROM photo_orders`),
      pool.query(`SELECT bib, phone, status, created_at, paid_at FROM photo_orders ORDER BY created_at DESC LIMIT 50`)]);
    res.json({ success: true, photos: p.rows[0], included_bibs: t.rows[0].n, orders: o.rows[0], recent_orders: pb.rows });
  });

  // ================= coupons =================
  const normCode = v => String(v || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 30);

  // Athlete (unlocked with BIB + mobile) redeems a coupon -> free HD access, no payment
  app.post("/api/photos/coupon", async (req, res) => {
    try {
      await ready;
      if (limited("cpn|" + clientIp(req), 15, 3600000)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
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
      res.json({ success: true, token: signToken({ bib: tok.bib, email: tok.email, lvl: "paid" }), level: "paid" });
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
    // decode the big original only once; the watermarked preview is made from the 1400px copy (much less memory)
    const med = await sharp(buf).rotate().resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    const pre = await watermarkBuf(med);
    const keys = { med_key: "med/" + id + ".jpg", preview_key: "preview/" + id + ".jpg" };
    s3();
    const put = (Key, Body) => _s3.send(new _cmds.PutObjectCommand({ Bucket: cfg.bucket, Key, Body, ContentType: "image/jpeg" }));
    const { client, sdk } = rek();
    // uploads, face index and text scan run at the same time (they only wait on the network)
    const rs = await Promise.all([
      put(keys.med_key, med), put(keys.preview_key, pre),
      client.send(new sdk.IndexFacesCommand({ CollectionId: cfg.collection, Image: { Bytes: med }, ExternalImageId: id, MaxFaces: 15, QualityFilter: "AUTO" })),
      client.send(new sdk.DetectTextCommand({ Image: { Bytes: med } }))]);
    const t = rs[3];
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
      { const sh = require("sharp"); sh.cache(false); sh.concurrency(1); }
      const conc = Math.min(Math.max(parseInt(process.env.PHOTOS_IMPORT_CONCURRENCY || "3", 10) || 3, 1), 8);
      let next = 0;
      const worker = async () => {
        while (next < objs.length) {
          const key = objs[next++];
          try {
            const id = "s" + crypto.createHash("sha1").update(key).digest("hex").slice(0, 16);
            if ((await pool.query(`SELECT 1 FROM photos WHERE id = $1`, [id])).rowCount) { job.skipped++; continue; }
            const o = await src.send(new _cmds.GetObjectCommand({ Bucket: from, Key: key }));
            const u8 = await o.Body.transformToByteArray();
            const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);   // no second copy in memory
            let hdKey = key;
            if (external) {   // keep our own copy of the original so HD downloads work from our bucket
              hdKey = "hd/" + id + ".jpg";
              await _s3.send(new _cmds.PutObjectCommand({ Bucket: cfg.bucket, Key: hdKey, Body: buf, ContentType: "image/jpeg" }));
            }
            await indexBuffer(id, hdKey, buf, windowMin, sched);
            job.done++;
          } catch (e) { job.failed++; if (job.errors.length < 30) job.errors.push(key + ": " + e.message); }
        }
      };
      await Promise.all(Array.from({ length: conc }, worker));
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

  // ================= switch HD downloads to a folder of full-size files (organiser) =================
  // Matches each gallery photo to a file in `prefix` by file name (ignoring a leading "upload-" and the extension) and
  // points its HD download at that file. Nothing is re-scanned or re-created. dry_run only reports.
  app.post("/api/photos/admin/link-hd", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      if (!needBucket(res)) return;
      const b = req.body || {};
      const prefix = String(b.prefix || "hd/").replace(/^\/+/, "").slice(0, 300);
      const minBytes = Math.max(0, parseInt(b.min_kb || "150", 10) || 0) * 1024;
      const norm = k => String(k || "").split("/").pop().replace(/\.[^.]+$/, "").replace(/^upload-/i, "").toLowerCase();
      s3();
      const files = new Map(); let token, listed = 0, small = 0; const sizes = [];
      do {
        const r = await _s3.send(new _cmds.ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: prefix, ContinuationToken: token }));
        (r.Contents || []).forEach(o => {
          if (!/\.jpe?g$/i.test(o.Key)) return;
          listed++; sizes.push(o.Size || 0);
          if ((o.Size || 0) < minBytes) { small++; return; }
          const n = norm(o.Key), cur = files.get(n);
          if (!cur || (o.Size || 0) > cur.size) files.set(n, { key: o.Key, size: o.Size || 0 });
        });
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      const photos = (await pool.query(`SELECT id, hd_key FROM photos`)).rows;
      let matched = 0, already = 0; const updates = []; const unmatched = [];
      for (const ph of photos) {
        const f = files.get(norm(ph.hd_key));
        if (!f) { if (unmatched.length < 8) unmatched.push(ph.hd_key.split("/").pop()); continue; }
        if (f.key === ph.hd_key) { already++; continue; }
        matched++; updates.push([ph.id, f.key]);
      }
      sizes.sort((x, y) => x - y);
      const kb = v => Math.round((v || 0) / 1024);
      const stats = { files_found: listed, too_small: small, min_kb: kb(sizes[0]), median_kb: kb(sizes[Math.floor(sizes.length / 2)]), max_kb: kb(sizes[sizes.length - 1]) };
      if (b.dry_run) return res.json({ success: true, dry_run: true, gallery_photos: photos.length, will_switch: matched, already_linked: already, no_match: photos.length - matched - already, sample_unmatched: unmatched, ...stats });
      if (b.confirm !== "APPLY") return res.status(400).json({ success: false, error: "Type APPLY to confirm." });
      for (const [id, key] of updates) await pool.query(`UPDATE photos SET hd_key = $2 WHERE id = $1`, [id, key]);
      res.json({ success: true, switched: updates.length, already_linked: already, no_match: photos.length - matched - already, ...stats });
    } catch (e) { console.error("link-hd error:", e); res.status(500).json({ success: false, error: "Could not read the folder. Check the folder name and the bucket permissions." }); }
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

  // ================= cancel a paid order, e.g. a test payment (organiser) =================
  // Without confirm:"VOID" it only lists the BIB's paid orders. The order stays in the table with status "void" (never marked paid again).
  app.post("/api/photos/admin/order/void", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {};
      const bib = normBib(b.bib);
      if (!bib) return res.status(400).json({ success: false, error: "Enter a BIB." });
      const one = b.order_id ? String(b.order_id).slice(0, 64) : null;
      const rows = (await pool.query(`SELECT order_id, amount, paid_at, kind, pick_ids FROM photo_orders WHERE bib = $1 AND status = 'paid' AND ($2::text IS NULL OR order_id = $2) ORDER BY created_at`, [bib, one])).rows;
      if (b.confirm !== "VOID") return res.json({ success: true, dry_run: true, bib, paid_orders: rows });
      const up = await pool.query(`UPDATE photo_orders SET status = 'void' WHERE bib = $1 AND status = 'paid' AND ($2::text IS NULL OR order_id = $2)`, [bib, one]);
      // a voided photo pack also takes back the photos it unlocked
      const taken = await pool.query(`DELETE FROM photo_picks WHERE bib = $1 AND order_id = ANY($2)`, [bib, rows.map(r => r.order_id)]);
      res.json({ success: true, bib, voided: up.rowCount, photos_locked_again: taken.rowCount, in_paid_list: !!(await pool.query(`SELECT 1 FROM photo_paid_bibs WHERE bib = $1`, [bib])).rowCount });
    } catch (e) { console.error("order void error:", e); res.status(500).json({ success: false, error: "Could not cancel the order." }); }
  });

  // ================= goodwill credit (organiser) =================
  // POST {password, bib, credits (1-20), note?, confirm:"ADD"} -> gives that BIB extra photo credits (shown as a paid pack of 0 rupees).
  // Without confirm it only shows what would happen. The BIB must already have a paid pack (no credits for strangers).
  app.post("/api/photos/admin/add-credit", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {};
      const bib = normBib(b.bib);
      const n = parseInt(b.credits, 10);
      if (!bib) return res.status(400).json({ success: false, error: "Enter a BIB." });
      if (!(n >= 1 && n <= 20)) return res.status(400).json({ success: false, error: "Credits must be 1 to 20." });
      const paid = await pool.query(`SELECT count(*)::int AS c FROM photo_orders WHERE bib = $1 AND status = 'paid' AND kind = 'pack' AND amount > 0`, [bib]);
      if (!paid.rows[0].c) return res.status(400).json({ success: false, error: "This BIB has no paid photo pack. Credits are only added to buyers." });
      const before = await creditsOf(bib);
      if (b.confirm !== "ADD") return res.json({ success: true, dry_run: true, bib, credits_now: before, credits_after: before + n });
      const oid = "gift_" + crypto.randomBytes(6).toString("hex");
      await pool.query(`INSERT INTO photo_orders (order_id, bib, amount, status, payment_id, paid_at, kind, credits) VALUES ($1,$2,0,'paid',$3,now(),'pack',$4)`,
        [oid, bib, ("goodwill: " + String(b.note || "")).slice(0, 120), n]);
      await pool.query(`INSERT INTO photo_activity (bib, email, action, detail) VALUES ($1,'admin','add-credit',$2)`, [bib, n + " credit(s) " + oid]).catch(() => {});
      res.json({ success: true, bib, added: n, order_id: oid, credits_before: before, credits_now: await creditsOf(bib) });
    } catch (e) { console.error("add-credit error:", e); res.status(500).json({ success: false, error: "Could not add the credit." }); }
  });

  // ================= remove old small photos that now have a full-size twin (organiser) =================
  // A gallery photo whose file is NOT under `prefix` (default "hd-full/") is "old". It is removed only when a gallery photo that IS under
  // `prefix` has the same file name AND the same shape (width : height). Old photos without such a twin are kept.
  // dry_run (default) only counts. The real run needs confirm:"DELETE". Files in your own folders (Shared with me/...) are never deleted.
  // AWS Rekognition answers "rate exceeded" when it is asked too fast: wait and try again (up to 8 times, waiting longer each time).
  async function rekRetry(fn) {
    for (let a = 0; ; a++) {
      try { return await fn(); }
      catch (e) {
        const m = String((e && (e.name || e.code)) || "") + " " + String((e && e.message) || "");
        if (a >= 8 || !/Throttl|Provisioned|Rate exceeded|TooManyRequests|LimitExceeded/i.test(m)) throw e;
        await new Promise(ok => setTimeout(ok, Math.min(30000, 1000 * Math.pow(2, a))));
      }
    }
  }
  // organiser: hide the small old photos that have no full-size copy (reversible: unhide:true). Photos a buyer already owns stay visible.
  app.post("/api/photos/admin/hide-small", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      const b = req.body || {};
      const prefix = String(b.prefix || "hd-full/").replace(/^\/+/, "").slice(0, 300);
      const real = b.confirm === "HIDE" && b.dry_run !== true;
      if (b.unhide === true) {
        if (!real) return res.json({ success: true, dry_run: true, will_unhide: (await pool.query(`SELECT count(*)::int AS n FROM photos WHERE hidden`)).rows[0].n });
        const u = await pool.query(`UPDATE photos SET hidden = false WHERE hidden`);
        return res.json({ success: true, unhidden: u.rowCount });
      }
      const where = `NOT COALESCE(hidden,false) AND left(hd_key, $1) <> $2 AND id NOT IN (SELECT photo_id FROM photo_picks)`;
      const args = [prefix.length, prefix];
      const will = (await pool.query(`SELECT count(*)::int AS n FROM photos WHERE ${where}`, args)).rows[0].n;
      const owned = (await pool.query(`SELECT count(*)::int AS n FROM photos WHERE NOT COALESCE(hidden,false) AND left(hd_key, $1) <> $2 AND id IN (SELECT photo_id FROM photo_picks)`, args)).rows[0].n;
      let hidden = 0;
      if (real) hidden = (await pool.query(`UPDATE photos SET hidden = true WHERE ${where}`, args)).rowCount;
      const c = (await pool.query(`SELECT count(*) FILTER (WHERE NOT COALESCE(hidden,false))::int AS visible, count(*) FILTER (WHERE COALESCE(hidden,false))::int AS hidden_total FROM photos`)).rows[0];
      res.json({ success: true, dry_run: !real, will_hide: will, hidden_now: hidden, small_but_owned_by_buyers_stay_visible: owned, visible_photos: c.visible, hidden_photos: c.hidden_total });
    } catch (e) { console.error("hide-small error:", e); res.status(500).json({ success: false, error: "Server error" }); }
  });

  // face data of photos that no longer exist in the gallery (athlete selfie faces "ath:BIB" are never touched)
  async function orphanFaces() {
    const { client, sdk } = rek();
    const have = new Set((await pool.query(`SELECT id FROM photos`)).rows.map(r => r.id));
    let token; const faceIds = [];
    do {
      const out = await rekRetry(() => client.send(new sdk.ListFacesCommand({ CollectionId: cfg.collection, NextToken: token, MaxResults: 1000 })));
      (out.Faces || []).forEach(f => { const x = f.ExternalImageId || ""; if (/^s[0-9a-f]{16}$/.test(x) && !have.has(x)) faceIds.push(f.FaceId); });
      token = out.NextToken;
      await new Promise(ok => setTimeout(ok, 300));
    } while (token);
    for (let i = 0; i < faceIds.length; i += 500) {
      await rekRetry(() => client.send(new sdk.DeleteFacesCommand({ CollectionId: cfg.collection, FaceIds: faceIds.slice(i, i + 500) })));
      await new Promise(ok => setTimeout(ok, 300));
    }
    return faceIds.length;
  }
  app.post("/api/photos/admin/clean-old", async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    try {
      await ready;
      if (!needBucket(res)) return;
      if (job.running) return res.status(409).json({ success: false, error: "An import is running. Wait for it to finish." });
      const b = req.body || {};
      const prefix = String(b.prefix || "hd-full/").replace(/^\/+/, "").slice(0, 300);
      const real = b.confirm === "DELETE" && b.dry_run !== true;
      if (b.faces_only === true && real) { const n = await orphanFaces(); return res.json({ success: true, faces_removed: n }); }
      const norm = k => String(k || "").split("/").pop().replace(/\.[^.]+$/, "").replace(/^upload-/i, "").toLowerCase();
      const shape = r => (r.width && r.height) ? Math.max(r.width, r.height) / Math.min(r.width, r.height) : 0;
      const all = (await pool.query(`SELECT id, hd_key, med_key, preview_key, width, height FROM photos`)).rows;
      const twins = new Map();
      all.forEach(r => { if (String(r.hd_key).startsWith(prefix)) twins.set(norm(r.hd_key), r); });
      const del = [], noTwin = [], wrongShape = [];
      all.forEach(r => {
        if (String(r.hd_key).startsWith(prefix)) return;
        const t = twins.get(norm(r.hd_key));
        if (!t) noTwin.push(r);
        else if (Math.abs(shape(r) - shape(t)) > 0.05) wrongShape.push(r);
        else del.push({ r, t });
      });
      const summary = { gallery_photos: all.length, full_size_photos: twins.size, old_photos: all.length - twins.size,
        will_remove: del.length, keep_no_twin: noTwin.length, keep_different_shape: wrongShape.length,
        sample: del.slice(0, 4).map(x => ({ old: x.r.hd_key, full_size: x.t.hd_key })) };
      if (!real) return res.json({ success: true, dry_run: true, ...summary });

      const ids = del.map(x => x.r.id);
      if (!ids.length) return res.json({ success: true, removed: 0, ...summary });
      // files this site made (med/ preview/, and hd/ copies) + database rows, in batches
      s3();
      let fileErrors = 0;
      for (let i = 0; i < del.length; i += 300) {
        const part = del.slice(i, i + 300), keys = [];
        part.forEach(x => { keys.push(x.r.med_key, x.r.preview_key); if (/^hd\//.test(x.r.hd_key)) keys.push(x.r.hd_key); });
        const uniq = [...new Set(keys.filter(k => typeof k === "string" && k.length > 0))];
        for (let k = 0; k < uniq.length; k += 900) {   // S3 accepts at most 1000 keys per delete request
          const out = await _s3.send(new _cmds.DeleteObjectsCommand({ Bucket: cfg.bucket, Delete: { Objects: uniq.slice(k, k + 900).map(Key => ({ Key })), Quiet: true } }));
          fileErrors += (out.Errors || []).length;
        }
        // photos someone already paid for (packs) move to the full-size twin, so they stay unlocked
        for (const x of part) {
          await pool.query(`INSERT INTO photo_picks (bib, photo_id, order_id) SELECT bib, $2, order_id FROM photo_picks WHERE photo_id = $1 ON CONFLICT DO NOTHING`, [x.r.id, x.t.id]);
          await pool.query(`DELETE FROM photo_picks WHERE photo_id = $1`, [x.r.id]);
        }
        await pool.query(`DELETE FROM photos WHERE id = ANY($1)`, [part.map(x => x.r.id)]);
      }
      // the photos are gone from the gallery; now clear their face data (best effort: if AWS is busy this can be repeated with faces_only)
      let faces = 0, facesNote = "";
      try { faces = await orphanFaces(); } catch (e) { facesNote = "Photos removed. Face data not cleaned yet (" + (e.message || "AWS busy") + "). It is harmless; repeat with faces_only to finish."; }
      res.json({ success: true, removed: ids.length, faces_removed: faces, faces_note: facesNote, file_errors: fileErrors, ...summary });
    } catch (e) { console.error("clean-old error:", e); res.status(500).json({ success: false, error: "Clean-up failed: " + (e.message || "server error") }); }
  });

  return { markPaid, reconcileBib };
};
