// Máy chủ CHÀO · XONG · CHỦ ĐỘNG – Phú Quý Gia (bản 2)
// Lưu dữ liệu trong PostgreSQL ở các bảng pqg2_* (không đụng tới bảng của bản cũ).
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT) || 3000;
const CHU_HE_THONG = "PQG-VP-0001";
const QUYEN = ["Nhân viên", "Tổ trưởng", "Quản lý", "BGĐ", "Quản trị"];
const COT_QUAN_TRI = new Set(["danhMuc", "cauHinhKPI"]);
const TRUONG_AI_CUNG_SUA = new Set(["daGioiThieu", "gioiThieuLuc", "gioiThieuBoi"]);
const TRUONG_TU_SUA = new Set(["pinHash", "doiPinLanDau", "daGioiThieu", "gioiThieuLuc", "gioiThieuBoi"]);
const PHIEN_HET_HAN_MS = 180 * 24 * 3600 * 1000;

const dbUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DB_URL;
const pool = new Pool(dbUrl ? { connectionString: dbUrl, max: 8 } : { max: 8 });

// ---------- bộ nhớ đệm ----------
const cols = new Map(); // c -> Map(id -> d)
const meta = new Map(); // k -> v
let ver = 0;
const sessions = new Map(); // token -> {nvId, luc}
let chu = { cid: null, han: 0 };
const nguoiCho = new Set();

const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const bamPin = (pin) => sha("pqg-salt:" + pin);
const col = (c) => { if (!cols.has(c)) cols.set(c, new Map()); return cols.get(c); };
const nvList = () => [...col("nhanVien").values()];
const nvById = (id) => col("nhanVien").get(String(id)) || null;
const hang = (q) => QUYEN.indexOf(q);
const laChu = (u) => !!u && u.maNV === CHU_HE_THONG;
const duocSua = (u) => !!u && (laChu(u) || u.duocSuaDuLieu === true);
const anPin = (c, d) => { if (c !== "nhanVien" || !d || !("pinHash" in d)) return d; const { pinHash, ...r } = d; return r; };

async function khoiTaoCSDL() {
  await pool.query(`CREATE TABLE IF NOT EXISTS pqg2_items (c text NOT NULL, id text NOT NULL, d jsonb, ver bigint NOT NULL, del boolean NOT NULL DEFAULT false, PRIMARY KEY (c, id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pqg2_meta (k text PRIMARY KEY, v jsonb, ver bigint NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pqg2_sessions (token text PRIMARY KEY, nv_id text NOT NULL, luc bigint NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pqg2_info (k text PRIMARY KEY, v text)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS pqg2_items_ver ON pqg2_items (ver)`);
}

async function napBoNho() {
  cols.clear(); meta.clear(); sessions.clear();
  const a = await pool.query(`SELECT c, id, d, ver, del FROM pqg2_items`);
  for (const r of a.rows) { ver = Math.max(ver, Number(r.ver)); if (!r.del) col(r.c).set(r.id, r.d); }
  const m = await pool.query(`SELECT k, v, ver FROM pqg2_meta`);
  for (const r of m.rows) { ver = Math.max(ver, Number(r.ver)); if (r.v !== null) meta.set(r.k, r.v); }
  const s = await pool.query(`SELECT token, nv_id, luc FROM pqg2_sessions`);
  for (const r of s.rows) sessions.set(r.token, { nvId: r.nv_id, luc: Number(r.luc) });
  const i = await pool.query(`SELECT v FROM pqg2_info WHERE k='ver'`);
  if (i.rows[0]) ver = Math.max(ver, Number(i.rows[0].v) || 0);
}

// Nạp dữ liệu ban đầu từ bản sao lưu (chỉ khi bảng còn trống)
async function napDuLieuDau() {
  const daCo = await pool.query(`SELECT v FROM pqg2_info WHERE k='daNapSaoLuu'`);
  if (daCo.rows[0]) return;
  const tep = path.join(__dirname, "du-lieu-dau.json");
  if (!fs.existsSync(tep)) { await pool.query(`INSERT INTO pqg2_info (k, v) VALUES ('daNapSaoLuu', 'khong-co-tep') ON CONFLICT (k) DO NOTHING`); return; }
  const j = JSON.parse(fs.readFileSync(tep, "utf8"));
  await thayToanBo(j.duLieu || j, "nap-dau:" + (j.luc || ""));
  console.log("[pqg] Đã nạp dữ liệu ban đầu từ bản sao lưu", j.luc || "");
}

async function luuVer(client) {
  await client.query(`INSERT INTO pqg2_info (k, v) VALUES ('ver', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [String(ver)]);
}

// Thay toàn bộ dữ liệu (khôi phục). Bản ghi cũ được đánh dấu xoá chứ không xoá khỏi bảng.
async function thayToanBo(duLieu, ghiChu) {
  const moiCols = new Map(), moiMeta = new Map();
  for (const [k, v] of Object.entries(duLieu || {})) {
    if (!k.startsWith("pqg_") || k === "pqg_token" || k === "pqg_meta_phien" || k === "pqg_meta_tab") continue;
    let x; try { x = typeof v === "string" ? JSON.parse(v) : v; } catch { continue; }
    if (k.startsWith("pqg_meta_")) moiMeta.set(k.slice(9), x);
    else if (Array.isArray(x)) moiCols.set(k.slice(4), x.filter((o) => o && o.id != null));
  }
  if (!moiCols.has("nhanVien") || !moiCols.get("nhanVien").length) throw new Error("Bản sao lưu không có nhân viên nào");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const v = ++ver;
    await client.query(`UPDATE pqg2_items SET del = true, d = NULL, ver = $1 WHERE del = false`, [v]);
    for (const [c, arr] of moiCols) for (const o of arr) {
      await client.query(`INSERT INTO pqg2_items (c, id, d, ver, del) VALUES ($1, $2, $3, $4, false) ON CONFLICT (c, id) DO UPDATE SET d = EXCLUDED.d, ver = EXCLUDED.ver, del = false`, [c, String(o.id), JSON.stringify(o), v]);
    }
    await client.query(`UPDATE pqg2_meta SET v = NULL, ver = $1`, [v]);
    for (const [k, x] of moiMeta) await client.query(`INSERT INTO pqg2_meta (k, v, ver) VALUES ($1, $2, $3) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ver = EXCLUDED.ver`, [k, JSON.stringify(x), v]);
    await client.query(`DELETE FROM pqg2_sessions`);
    await client.query(`INSERT INTO pqg2_info (k, v) VALUES ('daNapSaoLuu', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [ghiChu || "khoi-phuc"]);
    await luuVer(client);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  cols.clear(); meta.clear(); sessions.clear();
  for (const [c, arr] of moiCols) { const m = col(c); for (const o of arr) m.set(String(o.id), o); }
  for (const [k, x] of moiMeta) meta.set(k, x);
  baoThayDoi();
}

function anhChup() {
  const o = {};
  for (const [c, m] of cols) o[c] = [...m.values()].map((d) => anPin(c, d));
  return { ver, cols: o, meta: Object.fromEntries(meta) };
}

// ---------- quyền ----------
function kiemTra(u, op, khoiTaoMo) {
  if (op.t === "m") return null;
  const c = String(op.c || "");
  if (!c) return "Thiếu tên bảng";
  if (khoiTaoMo) return null; // chưa có ai: cho phép tạo dữ liệu đầu tiên
  if (!u) return "Phiên đăng nhập đã hết";
  if (COT_QUAN_TRI.has(c) && !duocSua(u)) return "Chỉ tài khoản được cấp quyền sửa dữ liệu mới sửa được mục này";
  if (c !== "nhanVien") return null;
  const cu = nvById(op.id);
  if (op.t === "d") return duocSua(u) && !(cu && laChu(cu) && !laChu(u)) ? null : "Chỉ tài khoản được cấp quyền sửa dữ liệu mới xoá được nhân sự";
  const moi = op.d || {};
  if (laChu(u)) return null;
  const doi = new Set();
  const tatCa = new Set([...Object.keys(cu || {}), ...Object.keys(moi)]);
  for (const k of tatCa) {
    if (k === "pinHash" && !("pinHash" in moi)) continue;
    if (JSON.stringify(cu ? cu[k] : undefined) !== JSON.stringify(moi[k])) doi.add(k);
  }
  if (!doi.size) return null;
  const chiGioiThieu = [...doi].every((k) => TRUONG_AI_CUNG_SUA.has(k));
  if (chiGioiThieu) return null;
  const cuaMinh = cu && String(cu.id) === String(u.id);
  if (cuaMinh && [...doi].every((k) => TRUONG_TU_SUA.has(k))) return null;
  if (!duocSua(u)) return "Chỉ tài khoản được cấp quyền sửa dữ liệu mới sửa được nhân sự";
  if (cu && laChu(cu)) return "Chỉ tài khoản PQG-VP-0001 được sửa tài khoản này";
  if (doi.has("duocSuaDuLieu") && !!moi.duocSuaDuLieu !== !!(cu && cu.duocSuaDuLieu)) return "Chỉ tài khoản PQG-VP-0001 được cấp quyền sửa dữ liệu";
  if (doi.has("maNV") && cu) return "Không đổi được mã nhân viên";
  if (cu && !cuaMinh && hang(cu.quyen) >= hang(u.quyen)) return "Chỉ tài khoản PQG-VP-0001 được sửa tài khoản này";
  if (doi.has("quyen") && (cuaMinh || hang(moi.quyen) >= hang(u.quyen))) return "Chỉ tài khoản PQG-VP-0001 được cấp quyền " + (moi.quyen || "");
  return null;
}

// ---------- thay đổi & chờ ----------
const nhatKy = []; // {ver, c, id, del, d} | {ver, k, v}
function baoThayDoi() { for (const f of [...nguoiCho]) f(); }

async function apDungOps(u, ops, khoiTaoMo) {
  const rejected = [];
  const ok = [];
  for (const op of ops) {
    if (!op || !["u", "d", "m"].includes(op.t)) continue;
    const ly = kiemTra(u, op, khoiTaoMo);
    if (ly) { rejected.push({ c: op.c, id: op.id, ly }); continue; }
    ok.push(op);
  }
  if (!ok.length) return rejected;
  const client = await pool.connect();
  const viec = [];
  try {
    await client.query("BEGIN");
    for (const op of ok) {
      const v = ++ver;
      if (op.t === "m") {
        const k = String(op.k);
        if (k === "phien" || k === "tab") continue;
        const val = op.v === undefined ? null : op.v;
        await client.query(`INSERT INTO pqg2_meta (k, v, ver) VALUES ($1, $2, $3) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ver = EXCLUDED.ver`, [k, JSON.stringify(val), v]);
        viec.push(() => { val === null ? meta.delete(k) : meta.set(k, val); });
        continue;
      }
      const c = String(op.c), id = String(op.id);
      if (op.t === "d") {
        await client.query(`INSERT INTO pqg2_items (c, id, d, ver, del) VALUES ($1, $2, NULL, $3, true) ON CONFLICT (c, id) DO UPDATE SET d = NULL, ver = EXCLUDED.ver, del = true`, [c, id, v]);
        viec.push(() => col(c).delete(id));
      } else {
        let d = op.d && typeof op.d === "object" ? { ...op.d } : {};
        d.id = op.d && op.d.id != null ? op.d.id : id;
        if (c === "nhanVien") { const cu = nvById(id); if (cu && !("pinHash" in d) && cu.pinHash) d.pinHash = cu.pinHash; }
        await client.query(`INSERT INTO pqg2_items (c, id, d, ver, del) VALUES ($1, $2, $3, $4, false) ON CONFLICT (c, id) DO UPDATE SET d = EXCLUDED.d, ver = EXCLUDED.ver, del = false`, [c, id, JSON.stringify(d), v]);
        viec.push(() => col(c).set(id, d));
      }
    }
    await luuVer(client);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); await napBoNho(); throw e; } finally { client.release(); }
  viec.forEach((f) => f());
  baoThayDoi();
  return rejected;
}

async function thayDoiTu(since) {
  const a = await pool.query(`SELECT c, id, d, del FROM pqg2_items WHERE ver > $1 ORDER BY ver`, [since]);
  const m = await pool.query(`SELECT k, v FROM pqg2_meta WHERE ver > $1`, [since]);
  return {
    ver,
    items: a.rows.map((r) => (r.del ? { c: r.c, id: r.id, del: true } : { c: r.c, id: r.id, d: anPin(r.c, r.d) })),
    meta: Object.fromEntries(m.rows.map((r) => [r.k, r.v])),
  };
}

// ---------- HTTP ----------
function gui(res, code, obj, them) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...(them || {}) });
  res.end(body);
}
function docBody(req, gioiHan = 30 * 1024 * 1024) {
  return new Promise((ok, loi) => {
    let n = 0; const buf = [];
    req.on("data", (b) => { n += b.length; if (n > gioiHan) { loi(new Error("qua-lon")); req.destroy(); } else buf.push(b); });
    req.on("end", () => { try { ok(buf.length ? JSON.parse(Buffer.concat(buf).toString("utf8")) : {}); } catch { ok({}); } });
    req.on("error", loi);
  });
}
function nguoiDung(req) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!t) return { token: "", u: null };
  const s = sessions.get(t);
  if (!s || Date.now() - s.luc > PHIEN_HET_HAN_MS) return { token: t, u: null };
  return { token: t, u: nvById(s.nvId) };
}
const khoiTaoMo = () => col("nhanVien").size === 0 && process.env.PQG_CHO_KHOI_TAO_MOI === "1";

const sai = new Map(); // ip -> {n, luc}
function biKhoa(ip) { const x = sai.get(ip); return x && x.n >= 20 && Date.now() - x.luc < 10 * 60 * 1000; }
function ghiSai(ip) { const x = sai.get(ip); if (!x || Date.now() - x.luc > 10 * 60 * 1000) sai.set(ip, { n: 1, luc: Date.now() }); else x.n++; }

const TEP_HTML = path.join(__dirname, "public", "index.html");
let html = null;
function layHtml() { if (!html) html = fs.readFileSync(TEP_HTML); return html; }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (!p.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return gui(res, 405, { loi: "Không hỗ trợ" });
      if (p === "/" || p === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        return res.end(req.method === "HEAD" ? undefined : layHtml());
      }
      if (p === "/healthz") return gui(res, 200, { ok: true, ver });
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Không tìm thấy");
    }
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    const { token, u } = nguoiDung(req);

    if (p === "/api/public") return gui(res, 200, { meta: Object.fromEntries(meta), khoiTao: khoiTaoMo() });

    if (p === "/api/nap-dau" && req.method === "POST") {
      const MA_NAP_BAM = "b5c2535df3f4bbb7809aed07d76917c7811480dfc4e9cbfd2a0cecae2ee4efbc"; // sha256 của mã nạp một lần
      const b = await docBody(req);
      if (sha(String(b.ma || "")) !== MA_NAP_BAM) return gui(res, 403, { loi: "Sai mã nạp" });
      if (col("nhanVien").size > 0) return gui(res, 409, { loi: "Đã có dữ liệu, không nạp đè" });
      try { await thayToanBo(b.duLieu, "nap-dau-api:" + (b.luc || "")); } catch (e) { return gui(res, 400, { loi: e.message }); }
      return gui(res, 200, { ok: true, nhanVien: col("nhanVien").size, ver });
    }

    if (p === "/api/login" && req.method === "POST") {
      if (biKhoa(ip)) return gui(res, 429, { loi: "Nhập sai quá nhiều lần, thử lại sau 10 phút" });
      const b = await docBody(req);
      const ma = String(b.maNV || "").trim().toUpperCase();
      const nv = nvList().find((x) => String(x.maNV || "").toUpperCase() === ma);
      if (!nv || !nv.pinHash || nv.pinHash !== bamPin(String(b.pin || ""))) { ghiSai(ip); return gui(res, 401, { loi: "Mã nhân viên hoặc PIN không đúng" }); }
      if (nv.trangThai === "Đã nghỉ") return gui(res, 403, { loi: "Tài khoản đã nghỉ việc, không đăng nhập được" });
      const t = crypto.randomBytes(32).toString("hex");
      const s = { nvId: String(nv.id), luc: Date.now() };
      await pool.query(`INSERT INTO pqg2_sessions (token, nv_id, luc) VALUES ($1, $2, $3)`, [t, s.nvId, s.luc]);
      sessions.set(t, s);
      return gui(res, 200, { token: t, data: anhChup() });
    }

    if (p === "/api/logout") {
      if (token) { sessions.delete(token); await pool.query(`DELETE FROM pqg2_sessions WHERE token = $1`, [token]); }
      return gui(res, 200, { ok: true });
    }

    if (p === "/api/push" && req.method === "POST") {
      const b = await docBody(req);
      const mo = khoiTaoMo();
      if (!u && !mo) return gui(res, 200, { hetPhien: true });
      const ops = Array.isArray(b.ops) ? b.ops.slice(0, 2000) : [];
      const rejected = await apDungOps(u, ops, mo);
      return gui(res, 200, { ok: true, ver, rejected });
    }

    if (!u) return gui(res, 401, { loi: "Phiên đăng nhập đã hết, mời đăng nhập lại" });

    if (p === "/api/snapshot") return gui(res, 200, anhChup());

    if (p === "/api/changes") {
      const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
      const cho = Math.min(25, Math.max(0, Number(url.searchParams.get("wait")) || 0)) * 1000;
      if (ver <= since && cho > 0) {
        await new Promise((xong) => {
          let h; const f = () => { clearTimeout(h); nguoiCho.delete(f); xong(); };
          h = setTimeout(f, cho); nguoiCho.add(f); req.on("close", f);
        });
      }
      if (res.writableEnded || res.destroyed) return;
      return gui(res, 200, ver > since ? await thayDoiTu(since) : { ver, items: [], meta: {} });
    }

    if (p === "/api/chu" && req.method === "POST") {
      const b = await docBody(req);
      const cid = String(b.cid || "");
      const now = Date.now();
      if (!chu.cid || chu.han < now || chu.cid === cid) chu = { cid, han: now + 75 * 1000 };
      return gui(res, 200, { chu: chu.cid === cid });
    }

    if (p === "/api/backup") {
      if (!laChu(u)) return gui(res, 403, { loi: "Chỉ tài khoản PQG-VP-0001 được sao lưu" });
      const o = {};
      for (const [c, m] of cols) o["pqg_" + c] = JSON.stringify([...m.values()]);
      for (const [k, v] of meta) o["pqg_meta_" + k] = JSON.stringify(v);
      return gui(res, 200, { duLieu: o });
    }

    if (p === "/api/restore" && req.method === "POST") {
      if (!laChu(u)) return gui(res, 403, { loi: "Chỉ tài khoản PQG-VP-0001 được khôi phục dữ liệu" });
      const b = await docBody(req);
      try { await thayToanBo(b.duLieu, "khoi-phuc:" + new Date().toISOString()); } catch (e) { return gui(res, 400, { loi: e.message || "Không khôi phục được" }); }
      return gui(res, 200, { ok: true });
    }

    return gui(res, 404, { loi: "Không có đường dẫn này" });
  } catch (e) {
    console.error("[pqg] lỗi", p, e && e.message);
    if (!res.headersSent) gui(res, 500, { loi: "Máy chủ gặp lỗi, thử lại sau" });
  }
});

(async () => {
  for (let lan = 1; ; lan++) {
    try { await khoiTaoCSDL(); break; } catch (e) { console.error("[pqg] chưa nối được CSDL, thử lại", lan, e.message); await new Promise((r) => setTimeout(r, 3000)); }
  }
  await napBoNho();
  await napDuLieuDau();
  await napBoNho();
  server.listen(PORT, "0.0.0.0", () => console.log(`[pqg] chạy cổng ${PORT}, ver=${ver}, nhân viên=${col("nhanVien").size}`));
})();
