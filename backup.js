// نسخة احتياطية سحابية إلى سحابية: Firestore -> ملف مشفر AES-256-GCM في مستودعات GitHub الخاصة بك.
// بيشتغل على سيرفرات GitHub Actions. الهاتف ومفتاح التشفير مش داخلين: المفتاح هو سر BACKUP_PASSPHRASE في GitHub.
// الصيغة نفس صيغة التطبيق (base64 لـ salt16 + iv12 + ciphertext + tag) فالتطبيق يقدر يستعيدها مباشرة.
const admin = require("firebase-admin");
const crypto = require("crypto");
const fs = require("fs");

const COLS = ["config", "secrets", "vkeys", "vmirrors", "announce"];
const KEEP = 30;

function encrypt(plain, pass) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(Buffer.from(pass, "utf8"), salt, 200000, 32, "sha256");
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return Buffer.concat([salt, iv, ct]).toString("base64");
}

const ser = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof admin.firestore.Timestamp) return { __ts: v.toMillis() };
  if (Array.isArray(v)) return v.map(ser);
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ser(x)]));
  return v;
};

const gh = async (repo, token, method, path, body) => {
  const r = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "filmko-backup" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r;
};

// يرفع الملف لمستودع GitHub إضافي (حساب تاني أو مستودع تاني ملكك)
async function pushGithub(repo, token, name, content) {
  const r = await gh(repo, token, "PUT", `backups/${name}`, { message: `backup ${name}`, content: Buffer.from(content).toString("base64") });
  if (!r.ok) throw new Error(`GitHub ${repo}: ${r.status}`);
}

// يرفع الملف لمشروع GitLab ملكك
async function pushGitlab(project, token, name, content) {
  const url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(project)}/repository/files/${encodeURIComponent("backups/" + name)}`;
  const body = JSON.stringify({ branch: "main", commit_message: `backup ${name}`, content, encoding: "text" });
  const h = { "PRIVATE-TOKEN": token, "Content-Type": "application/json" };
  let r = await fetch(url, { method: "POST", headers: h, body });
  if (!r.ok) r = await fetch(url, { method: "PUT", headers: h, body });
  if (!r.ok) throw new Error(`GitLab ${project}: ${r.status}`);
}


// ---- مصدر من غير فايرستور -------------------------------------------------------------------
// لما فايرستور يرد 429 (أو أي فشل)، النسخة بتتكوّن من الكتالوج الاستاتيك المنشور: نفس المحتوى اللي
// التطبيق بيقراه لما القاعدة تكون مقفولة، وبيتبني أصلًا من فايرستور وقت النشر. النسخة الاحتياطية
// بتفضل شغالة والقاعدة مش شرط. لو حابب تجبر المصدر ده: BACKUP_SOURCE=static
async function staticSource() {
  const SITE = process.env.CATALOG_SITE || "filmko-main";
  const base = `https://${SITE}.web.app`;
  const j = async (p) => {
    const r = await fetch(`${base}${p}?x=${Date.now()}`, { headers: { "Cache-Control": "no-cache" } });
    if (!r.ok) throw new Error(`${p} HTTP ${r.status}`);
    return r.json();
  };
  const idx = await j("/cat/index.json");
  const out = { v: 1, source: "static", site: SITE, titles: [] };
  for (const t of ((idx && idx.titles) || [])) {
    if (!t || !t.id) continue;
    const rec = { id: t.id, data: t.d || t };
    try { rec.detail = await j("/cat/e/" + t.id + ".json"); } catch (e) { rec.detail = null; }
    out.titles.push(rec);
  }
  try { out.qn = (await j("/cat/qn.json")).qn || {}; } catch (e) { out.qn = {}; }
  try { out.app = await j("/cat/app.json"); } catch (e) { out.app = null; }
  return out;
}

(async () => {
  const pass = process.env.BACKUP_PASSPHRASE;
  if (!pass || pass.length < 8) throw new Error("السر BACKUP_PASSPHRASE ناقص أو أقصر من 8 حروف");
  const wantStatic = String(process.env.BACKUP_SOURCE || "").toLowerCase() === "static";
  let db = null;
  let out = null;
  if (!wantStatic) {
    try {
      admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
      db = admin.firestore();
      out = { v: 1, source: "firestore", titles: [] };
      for (const d of (await db.collection("titles").get()).docs) {
        const eps = (await d.ref.collection("episodes").get()).docs.map((e) => ({ id: e.id, data: ser(e.data()) }));
        out.titles.push({ id: d.id, data: ser(d.data()), episodes: eps });
      }
      for (const c of COLS) out[c] = (await db.collection(c).get()).docs.map((d) => ({ id: d.id, data: ser(d.data()) }));
    } catch (e) {
      // فايرستور مش متاح (429 مثلًا): النسخة بتتكوّن من الكتالوج المنشور بدل ما الشغل كله يقع
      console.error("firestore unavailable (" + String((e && e.message) || e) + "): backing up the published catalog instead");
      db = null;
      out = await staticSource();
      out.fallback = String((e && e.message) || e).slice(0, 200);
    }
  } else {
    out = await staticSource();
  }

  fs.mkdirSync("backups", { recursive: true });
  const sig = crypto.createHash("sha256").update(JSON.stringify(out)).digest("hex");
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync("backups/status.json", "utf8")); } catch (e) {}
  const now = Date.now();
  const status = { ok: true, at: now, sig, source: out.source || "firestore", titles: out.titles.length, lastUpload: prev.lastUpload || 0, name: prev.name || "", dest: prev.dest || {} };

  // نسخة تزايدية: لو مفيش تغيير من آخر نسخة، ما نرفعش ملف جديد (بس نحدّث status.json عشان الجدولة تفضل شغالة)
  if (prev.sig !== sig || process.env.FORCE === "true") {
    out.at = now;
    const text = encrypt(Buffer.from(JSON.stringify(out), "utf8"), pass);
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, "0");
    const base = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
    // تقسيم تلقائي: لو النسخة كبيرة بتتقسم لأجزاء (NAME.p001.enc ...) بدون حد أعلى لعدد الأجزاء
    const PART = parseInt(process.env.PART_CHARS || "30000000", 10);
    const parts = text.length <= PART ? [{ n: base + ".enc", t: text }] : [];
    for (let i = 0; parts.length === 0 || (i * PART < text.length && text.length > PART); i++) {
      if (i * PART >= text.length) break;
      parts.push({ n: `${base}.p${String(i + 1).padStart(3, "0")}.enc`, t: text.slice(i * PART, (i + 1) * PART) });
    }
    for (const pt of parts) fs.writeFileSync("backups/" + pt.n, pt.t);
    const name = base + (parts.length > 1 ? ".p001.enc" : ".enc");
    status.name = name; status.lastUpload = now; status.parts = parts.length;
    const baseOf = (f) => f.replace(/\.p\d{3}\.enc$/, "").replace(/\.enc$/, "");
    const bases = [...new Set(fs.readdirSync("backups").filter((f) => f.endsWith(".enc")).map(baseOf))].sort();
    const drop = new Set(bases.slice(0, Math.max(0, bases.length - KEEP)));
    fs.readdirSync("backups").filter((f) => f.endsWith(".enc") && drop.has(baseOf(f))).forEach((f) => fs.unlinkSync("backups/" + f));

    // أماكن إضافية (اختيارية): كل مكان فشله ما يوقفش الباقي، لكن بيتسجل ويفشّل الـ workflow في الآخر عشان توصلك رسالة
    const errs = [];
    const extraRepos = (process.env.EXTRA_GITHUB_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const r of extraRepos) {
      try { for (const pt of parts) await pushGithub(r, process.env.EXTRA_GITHUB_TOKEN, pt.n, pt.t); status.dest[r] = { ok: true, at: now }; }
      catch (e) { status.dest[r] = { ok: false, at: now, err: String(e.message) }; errs.push(String(e.message)); }
    }
    if (process.env.GITLAB_PROJECT && process.env.GITLAB_TOKEN) {
      const g = "gitlab:" + process.env.GITLAB_PROJECT;
      try { for (const pt of parts) await pushGitlab(process.env.GITLAB_PROJECT, process.env.GITLAB_TOKEN, pt.n, pt.t); status.dest[g] = { ok: true, at: now }; }
      catch (e) { status.dest[g] = { ok: false, at: now, err: String(e.message) }; errs.push(String(e.message)); }
    }
    if (errs.length) { status.ok = false; status.err = errs.join("; "); }
    console.log("saved", name, out.titles.length, "titles");
  } else {
    console.log("no change since last backup");
  }
  fs.writeFileSync("backups/status.json", JSON.stringify(status));
  if (!status.ok) { console.error(status.err); process.exit(1); }
})().catch((e) => {
  console.error(e);
  try {
    fs.mkdirSync("backups", { recursive: true });
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync("backups/status.json", "utf8")); } catch (x) {}
    fs.writeFileSync("backups/status.json", JSON.stringify({ ...prev, ok: false, at: Date.now(), err: String(e.message || e).slice(0, 300) }));
  } catch (x) {}
  process.exit(1);
});
