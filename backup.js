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

// ---- تليجرام: القناة هي المخزن الأساسي. كل جزء مستند مستقل، والمرجع tg://<chat>/m:<manifest id>.
// ممكن أكتر من بوت وقناة: TG_BOTS = [{"name","token","chat"}, ...] وكل بوت بياخد جزء من الأجزاء بالتناوب،
// وكل بوت عنده 20 رسالة في الدقيقة، فالأجزاء بتتوزع عشان الوقت يقصر بدل ما كله يصطف ورا بوت واحد.
function tgBots() {
  let list = [];
  if (process.env.TG_BOTS) {
    try {
      const a = JSON.parse(process.env.TG_BOTS);
      if (Array.isArray(a)) list = a.map((x, i) => ({ name: String((x && x.name) || ("b" + i)), token: String((x && x.token) || ""), chat: String((x && x.chat) || "") })).filter((x) => x.token);
    } catch (e) { list = []; }
  }
  if (!list.length && process.env.TG_BOT_TOKEN) list = [{ name: "b0", token: process.env.TG_BOT_TOKEN, chat: String(process.env.TG_CHAT_ID || "") }];
  return list;
}

const TG_PART = 18874368; // 18 MiB: أكبر من كده البوت مش بيقدر يقرا الملف تاني (حد getFile = 20 MB)

async function tgSendDoc(bot, name, buf) {
  const fd = new FormData();
  fd.append("chat_id", bot.chat);
  fd.append("document", new Blob([buf]), name);
  const r = await fetch(`https://api.telegram.org/bot${bot.token}/sendDocument`, { method: "POST", body: fd });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`sendDocument ${name} via ${bot.name}: ${j.error_code || r.status} ${j.description || ""}`.trim());
  return j.result.document.file_id;
}

// إثبات إن النسخة مقروءة من مكان تاني (تليجرام) قبل أي حذف
async function tgVerify(bot, fid, expect) {
  const j = await (await fetch(`https://api.telegram.org/bot${bot.token}/getFile?file_id=${encodeURIComponent(fid)}`)).json().catch(() => ({}));
  if (!j.ok) throw new Error(`getFile via ${bot.name}: ${j.error_code || "?"} ${j.description || ""}`.trim());
  if (expect && j.result.file_size && j.result.file_size !== expect) throw new Error(`getFile size ${j.result.file_size} != ${expect}`);
  return j.result.file_size || 0;
}

// كل بوت بيرفع أجزاءه بالترتيب، ومعدل 20 رسالة/دقيقة لكل بوت+قناة، فبنفصل كل إرسال عن اللي بعده
const TG_GAP_MS = parseInt(process.env.TG_GAP_MS || "3200", 10);

async function tgUploadAll(bots, parts) {
  const per = bots.map(() => []);
  parts.forEach((pt, i) => per[i % bots.length].push({ i, pt }));
  const out = [];
  const work = per.map(async (mine, bi) => {
    const bot = bots[bi];
    let last = 0;
    for (const { i, pt } of mine) {
      const buf = Buffer.from(pt.t, "utf8");
      const wait = last + TG_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const fid = await tgSendDoc(bot, pt.n, buf);
      last = Date.now();
      const size = await tgVerify(bot, fid, buf.length);
      out[i] = { i: i + 1, bot: bi, name: pt.n, file_id: fid, size, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
    }
  });
  await Promise.all(work);
  return out;
}

// نسخ مباشر لقاعدة Firestore بديلة (مشروعك التاني). بيشتغل بس لو سر ALT_FIREBASE_SERVICE_ACCOUNT موجود
async function replicateAlt(srcDb) {
  const alt = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.ALT_FIREBASE_SERVICE_ACCOUNT)) }, "alt");
  const dst = alt.firestore();
  let batch = dst.batch(), n = 0, total = 0;
  const put = async (ref, data) => {
    batch.set(ref, data); n++; total++;
    if (n >= 400) { await batch.commit(); batch = dst.batch(); n = 0; }
  };
  for (const c of COLS) for (const d of (await srcDb.collection(c).get()).docs) await put(dst.collection(c).doc(d.id), d.data());
  for (const t of (await srcDb.collection("titles").get()).docs) {
    await put(dst.collection("titles").doc(t.id), t.data());
    for (const e of (await t.ref.collection("episodes").get()).docs) await put(dst.collection("titles").doc(t.id).collection("episodes").doc(e.id), e.data());
  }
  if (n > 0) await batch.commit();
  return total;
}

(async () => {
  const pass = process.env.BACKUP_PASSPHRASE;
  if (!pass || pass.length < 8) throw new Error("السر BACKUP_PASSPHRASE ناقص أو أقصر من 8 حروف");
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();

  const out = { v: 1, titles: [] };
  for (const d of (await db.collection("titles").get()).docs) {
    const eps = (await d.ref.collection("episodes").get()).docs.map((e) => ({ id: e.id, data: ser(e.data()) }));
    out.titles.push({ id: d.id, data: ser(d.data()), episodes: eps });
  }
  for (const c of COLS) out[c] = (await db.collection(c).get()).docs.map((d) => ({ id: d.id, data: ser(d.data()) }));

  fs.mkdirSync("backups", { recursive: true });
  const sig = crypto.createHash("sha256").update(JSON.stringify(out)).digest("hex");
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync("backups/status.json", "utf8")); } catch (e) {}
  const now = Date.now();
  const status = { ok: true, at: now, sig, titles: out.titles.length, lastUpload: prev.lastUpload || 0, name: prev.name || "", dest: prev.dest || {} };

  // نسخة تزايدية: لو مفيش تغيير من آخر نسخة، ما نرفعش ملف جديد (بس نحدّث status.json عشان الجدولة تفضل شغالة)
  if (prev.sig !== sig || process.env.FORCE === "true") {
    out.at = now;
    const text = encrypt(Buffer.from(JSON.stringify(out), "utf8"), pass);
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, "0");
    const base = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
    // كل جزء بيتحسب بـ 18 MiB عشان البوت يقدر يقراه تاني، والتقسيم مش بيتحكم فيه حجم النسخة
    const PART = TG_PART;
    const parts = [];
    if (text.length <= PART) parts.push({ n: base + ".enc", t: text });
    else for (let i = 0; i * PART < text.length; i++) parts.push({ n: `${base}.p${String(i + 1).padStart(3, "0")}.enc`, t: text.slice(i * PART, (i + 1) * PART) });
    for (const pt of parts) fs.writeFileSync("backups/" + pt.n, pt.t);
    const name = base + (parts.length > 1 ? ".p001.enc" : ".enc");
    status.name = name; status.lastUpload = now; status.parts = parts.length;
    const wholeSha = crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

    // ---- 1) تليجرام: المخزن الأساسي. مفيش رفع على GitHub أو GitLab جديد
    const errs = [];
    const bots = tgBots();
    let up = [];
    let ref = "";
    let tgOk = false;
    try {
      if (!bots.length) throw new Error("مفيش بوت تليجرام مضبوط (TG_BOTS أو TG_BOT_TOKEN)");
      up = await tgUploadAll(bots, parts);
      if (up.length !== parts.length || up.some((x) => !x)) throw new Error("بعض الأجزاء ما اترفعتش");
      const manifest = { v: 2, name: base, size: Buffer.byteLength(text), part: PART, sha256: wholeSha, parts: up, at: now };
      const mfid = await tgSendDoc(bots[0], base + ".tgmanifest.json", Buffer.from(JSON.stringify(manifest), "utf8"));
      await tgVerify(bots[0], mfid, 0);
      ref = `tg://${bots[0].chat}/m:${mfid}`;
      tgOk = true;
      status.dest["telegram"] = { ok: true, at: now, ref, parts: up.length, bots: bots.length };
    } catch (e) {
      status.dest["telegram"] = { ok: false, at: now, err: String(e.message) };
      errs.push("telegram: " + String(e.message));
    }

    // ---- 2) مستند التوجيه: آخر نسخة، مكانها، وبصمتها (التطبيق بيقرأ ده للاستعادة)
    const latest = { v: 1, name: base, at: now, sig, size: Buffer.byteLength(text), sha256: wholeSha, ref, verified: tgOk, parts: up.filter(Boolean) };
    fs.writeFileSync("backups/latest.json", JSON.stringify(latest, null, 2));
    let idx = [];
    try { idx = JSON.parse(fs.readFileSync("backups/index.json", "utf8")); } catch (e) {}
    if (!Array.isArray(idx)) idx = [];
    if (tgOk) {
      idx = [{ name: base, at: now, sig, sha256: wholeSha, ref, parts: up.length, verified: true }, ...idx.filter((x) => x && x.name !== base)].slice(0, 200);
      fs.writeFileSync("backups/index.json", JSON.stringify(idx, null, 2));
    }

    // أماكن إضافية (اختيارية): كل مكان فشله ما يوقفش الباقي، لكن بيتسجل ويفشّل الـ workflow في الآخر عشان توصلك رسالة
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
    if (process.env.ALT_FIREBASE_SERVICE_ACCOUNT) {
      try { const c = await replicateAlt(db); status.dest["alt-firestore"] = { ok: true, at: now, docs: c }; }
      catch (e) { status.dest["alt-firestore"] = { ok: false, at: now, err: String(e.message) }; errs.push("alt-firestore: " + String(e.message)); }
    }
    // ---- 3) التنضيف: بنحذف النسخة المحلية بس لما نفس البصمة تكون متأكد إنها مقروءة من مكان تاني.
    // القاعدة: مفيش حذف لأي نسخة مش مثبت إن ليها نسخة مقروءة بنفس sha256. النسخ القديمة اللي
    // اترفعت قبل تليجرام ما دخلت الخدمة مالهاش سجل هنا، فبتفضل زي ما هي ومش بتتمسح.
    const verified = new Set(idx.filter((x) => x && x.verified).map((x) => x.sha256));
    if (tgOk) verified.add(wholeSha);
    const baseOf = (f) => f.replace(/\.p\d{3}\.enc$/, "").replace(/\.enc$/, "");
    let removed = 0;
    for (const f of fs.readdirSync("backups").filter((x) => x.endsWith(".enc"))) {
      const b = baseOf(f);
      const e = idx.find((x) => x && x.name === b);
      const sha = b === base ? wholeSha : (e && e.verified ? e.sha256 : null);
      if (sha && verified.has(sha)) { fs.unlinkSync("backups/" + f); removed++; }
    }
    status.janitor = { removed, kept: fs.readdirSync("backups").filter((x) => x.endsWith(".enc")).length };
    if (errs.length) { status.ok = false; status.err = errs.join("; "); }
    console.log("saved", name, out.titles.length, "titles", tgOk ? ("tg " + ref) : "tg FAILED");
  } else {
    console.log("no change since last backup");
  }
  fs.writeFileSync("backups/status.json", JSON.stringify(status));
  // حالة آخر تشغيل في Firestore عشان لوحة الأدمن تعرضها (hub/backup_run)
  try { await db.doc("hub/backup_run").set({ at: Date.now(), ok: !!status.ok, name: status.name || "", parts: status.parts || 0, err: String(status.err || "").slice(0, 300) }); } catch (e) { console.error("backup_run write failed: " + e.message); }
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
