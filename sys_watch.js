// Filmko — الحارس السحابي (بيشتغل على GitHub Actions، مش على الموبايل).
// بيفحص: قاعدة Firebase الأساسية والبديلة، قواعد Firestore، توكنات GitHub (رفع الأفلام / النسخ الاحتياطي)،
// دومين الـQR، والنسخ الاحتياطي. لو الحالي وقع وفيه بديل سليم بيبدّل لوحده، وبيكتب النتيجة في Firestore:
//   sysguard/status        ← آخر حالة (التطبيق بيقراها بطلب واحد خفيف)
//   sysguard_log/<id>      ← سجل بإضافة فقط (مبيتمسحش)
// مبيكتبش ولا بيطبع أي توكن أو مفتاح: أسماء وعمليات بس.
"use strict";
const fs = require("fs");

const VER = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, label) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error((label || "op") + " timeout")), ms))]);
const clean = (s) => String(s == null ? "" : s).replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "***").replace(/\s+/g, " ").slice(0, 160);

/** حالة HTTP بس (0 = مفيش اتصال/DNS/TLS/مهلة) */
async function httpStatus(url, headers) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(url, { headers: headers || {}, signal: ac.signal, redirect: "follow" });
    return r.status;
  } catch (_) { return 0; } finally { clearTimeout(t); }
}

const mk = (key, title, usedFor, current, alt, level, note) => ({ key, title, usedFor, current: String(current || "—"), alt: String(alt || "—"), level, note });

/**
 * io = { primary, alt, status(url, headers), rules, readJson(path), runId }
 *   primary/alt: { project, get(path), set(path,obj), tx(path, fn) }   (alt ممكن يكون null)
 *   rules: { check(which) -> {same:boolean}, publish(which) }          (which = "primary" | "alt")
 */
async function run(io) {
  const at = Date.now();
  const logs = [];
  const log = (area, text) => logs.push({ at, area, text: clean(text) });
  const points = [];

  // ------------------------------------------------ Firebase
  const probe = async (db) => {
    if (!db) return null;
    try { await withTimeout(db.get("config/app"), 15000, "firestore"); return true; } catch (e) {
      return /PERMISSION_DENIED|permission/i.test(String(e && e.message)) ? true : false;
    }
  };
  const pOk = await probe(io.primary);
  const aOk = await probe(io.alt);
  const dataDb = pOk ? io.primary : aOk ? io.alt : null;

  let prev = null;
  if (dataDb) { try { prev = await withTimeout(dataDb.get("sysguard/status"), 10000, "prev"); } catch (_) {} }
  const prevStreaks = (prev && prev.streaks) || {};
  const streaks = {};
  const prevSig = (prev && prev.sig) || {};

  const fbUsed = "كل بيانات التطبيق: الأفلام والمستخدمين والشات والإعدادات";
  const pName = (io.primary && io.primary.project) || "الأساسية";
  const aName = io.alt ? io.alt.project || "البديلة" : "مفيش";
  streaks.fb = pOk ? 0 : (prevStreaks.fb || 0) + 1;
  if (!pOk && !aOk) points.push(mk("fb", "قاعدة البيانات (Firebase)", fbUsed, pName, aName, streaks.fb >= 2 ? 2 : 1, "الأساسية والبديلة مش بيردوا من السيرفر (ممكن عطل مؤقت عند جوجل أو حساب الخدمة اتغيّر)"));
  else if (!pOk) points.push(mk("fb", "قاعدة البيانات (Firebase)", fbUsed, pName, aName, streaks.fb >= 2 ? 2 : 1,
    "الأساسية (" + pName + ") مش بتردّ والبديلة (" + aName + ") شغالة: التطبيق بيحوّل للبديلة لوحده. ضيف قاعدة بديلة جديدة من النظام ← الحالة ← تحقق وإضافة"));
  else if (!io.alt) points.push(mk("fb", "قاعدة البيانات (Firebase)", fbUsed, pName, "مفيش", 1, "الحارس السحابي مش شايف قاعدة بديلة: ضيف حساب خدمة البديلة (ALT_FIREBASE_SERVICE_ACCOUNT) من النسخ الاحتياطي"));
  else if (!aOk) points.push(mk("fb", "قاعدة البيانات (Firebase)", fbUsed, pName, aName, 1, "القاعدة البديلة (" + aName + ") مش بتردّ: ضيف بديلة سليمة"));
  else points.push(mk("fb", "قاعدة البيانات (Firebase)", fbUsed, pName, aName, 0, "الأساسية والبديلة شغالين"));

  if (!dataDb) {
    return finish(io, points, logs, streaks, prevSig, null, at, prev);
  }

  // ------------------------------------------------ قواعد Firestore (بتتصلّح لوحدها لو اتغيّرت)
  if (io.rules) {
    const bits = [];
    let level = 0;
    for (const which of ["primary", "alt"]) {
      if (!io[which]) continue;
      if (which === "primary" ? !pOk : !aOk) continue;
      try {
        const r = await withTimeout(io.rules.check(which), 20000, "rules");
        if (!r.same) {
          await withTimeout(io.rules.publish(which), 30000, "rules-publish");
          const r2 = await withTimeout(io.rules.check(which), 20000, "rules");
          if (r2.same) { bits.push((which === "primary" ? "الأساسية" : "البديلة") + ": اتصلّحت"); log("القواعد", "قواعد " + (which === "primary" ? "الأساسية" : "البديلة") + " كانت مختلفة عن الملف واتنشرت من جديد"); }
          else { level = 1; bits.push((which === "primary" ? "الأساسية" : "البديلة") + ": مختلفة وتعذّر الإصلاح"); }
        } else bits.push((which === "primary" ? "الأساسية" : "البديلة") + ": سليمة");
      } catch (e) { level = Math.max(level, 1); bits.push((which === "primary" ? "الأساسية" : "البديلة") + ": تعذّر الفحص (" + clean(e.message).slice(0, 60) + ")"); }
    }
    if (bits.length) points.push(mk("rules", "قواعد Firestore", "صلاحيات القراءة والكتابة على كل البيانات", "الملف المعتمد", "—", level, bits.join(" • ")));
  }

  // ------------------------------------------------ توكنات GitHub
  for (const [svc, title, used] of [
    ["video", "توكن GitHub: رفع الأفلام", "رفع الأفلام وتشغيل الـworkflows"],
    ["backup", "توكن GitHub: النسخ الاحتياطي", "النسخ الاحتياطي المشفّر"]
  ]) {
    const key = "tok_" + svc;
    let doc = null;
    try { doc = await withTimeout(dataDb.get("secrets/src_" + svc), 15000, "tokens"); } catch (e) {
      points.push(mk(key, title, used, "—", "—", 1, "تعذّرت قراءة التوكنات (" + clean(e.message).slice(0, 60) + ")")); continue;
    }
    const items = ((doc && doc.items) || []).filter((s) => s && s.enabled !== false && s.key);
    if (!items.length) { points.push(mk(key, title, used, "مفيش", "مفيش", 1, "مفيش توكن مضاف: ضيف توكن من النظام ← الحالة ← تحقق وإضافة")); continue; }
    const res = await Promise.all(items.map(async (s) => ({
      s, code: await io.status("https://api.github.com/user", { Authorization: "Bearer " + String(s.key).trim(), Accept: "application/vnd.github+json", "User-Agent": "filmko-sys-watch" })
    })));
    const dead = res.filter((x) => x.code === 401);
    const alive = res.filter((x) => x.code === 200);
    const first = res[0];
    let switched = "";
    if (first.code === 401 && alive.length) {
      const deadId = first.s.id;
      const aliveIds = alive.map((x) => x.s.id);
      try {
        const done = await withTimeout(dataDb.tx("secrets/src_" + svc, (d) => {
          const all = (d && d.items) || [];
          if (!all.length || all[0].id !== deadId) return null; // اتغيّر من حد تاني: ما نلمسوش
          const front = aliveIds.map((id) => all.find((x) => x.id === id)).filter(Boolean);
          if (!front.length) return null;
          const rest = all.filter((x) => !front.includes(x));
          return Object.assign({}, d, { items: front.concat(rest) });
        }), 20000, "tokens-tx");
        if (done) { switched = alive[0].s.name || "البديل"; log("التوكنات", "التوكن الأساسي (" + (first.s.name || "?") + ") وقع واتبدّل تلقائي بـ (" + switched + ") — " + title); }
      } catch (e) { log("التوكنات", "تعذّر التبديل التلقائي: " + e.message); }
    }
    const curName = switched || (first.code === 401 ? first.s.name : first.s.name) || "الأساسي";
    const names = items.map((s) => s.name || "?");
    const altTxt = (switched ? [first.s.name] : names.slice(1)).filter(Boolean).join("، ") || "مفيش";
    const deadNames = dead.map((x) => x.s.name || "?").join("، ");
    if (switched) points.push(mk(key, title, used, curName, altTxt, 2, "الأساسي (" + first.s.name + ") وقع واتبدّل تلقائي بـ (" + switched + "). امسح القديم وضيف بديل جديد (إنشاء سريع ← تحقق وإضافة)"));
    else if (first.code === 401 && !alive.length) points.push(mk(key, title, used, curName, altTxt, 2, "كل التوكنات واقعة: اعمل توكن جديد وضيفه"));
    else if (dead.length) points.push(mk(key, title, used, curName, altTxt, 1, "توكن بديل واقع (" + deadNames + "): امسحه وضيف بديل جديد"));
    else if (items.length === 1) points.push(mk(key, title, used, curName, "مفيش", 1, "مفيش توكن بديل: ضيف واحد (إنشاء سريع ← تحقق وإضافة)"));
    else if (res.some((x) => x.code === 0 || x.code >= 500)) points.push(mk(key, title, used, curName, altTxt, 0, "الأساسي والبدائل سليمة (GitHub ردّ متأخر على بعضها، هيتعاد)"));
    else points.push(mk(key, title, used, curName, altTxt, 0, "الأساسي والبدائل سليمة"));
  }

  // ------------------------------------------------ دومين الـQR
  try {
    const cfg = (await withTimeout(dataDb.get("config/app"), 15000, "domains")) || {};
    const list = Array.isArray(cfg.domains) ? cfg.domains.filter((d) => d && d.host) : [];
    const act = String(cfg.domainActive || "").trim().toLowerCase();
    const used = "روابط الـQR والرابط القصير اللي بتفتح صفحة التحميل";
    const names = list.map((d) => d.host).join("، ") || "مفيش";
    if (!list.length) points.push(mk("domain", "دومين الـQR", used, "الرابط الأساسي", "مفيش", 1, "مفيش دومين بديل: الـQR شغال على الرابط الأساسي. ضيف دومين من النظام ← الحالة"));
    else if (!act) points.push(mk("domain", "دومين الـQR", used, "الرابط الأساسي", names, 0, "الـQR على الرابط الأساسي والدومينات المضافة (" + list.length + ") جاهزة كبدائل"));
    else {
      const alts = list.filter((d) => d.host !== act).map((d) => d.host);
      const st = await io.status("https://" + act + "/");
      const curBad = st === 0 || st >= 500;
      streaks.domain = curBad ? (prevStreaks.domain || 0) + 1 : 0;
      if (!curBad) points.push(mk("domain", "دومين الـQR", used, act, alts.join("، ") || "مفيش", alts.length ? 0 : 1, alts.length ? "الدومين الحالي شغال والبدائل جاهزة" : "مفيش دومين بديل: ضيف واحد"));
      else if (streaks.domain < 2) points.push(mk("domain", "دومين الـQR", used, act, alts.join("، ") || "مفيش", 1, "الدومين (" + act + ") مردّش المرة دي، هيتعاد الفحص قبل أي تبديل"));
      else {
        let pick = "";
        for (const h of alts) { const s2 = await io.status("https://" + h + "/"); if (s2 >= 200 && s2 < 400) { pick = h; break; } }
        const stamp = new Date(at).toISOString().slice(0, 16).replace("T", " ");
        if (pick) {
          const done = await withTimeout(dataDb.tx("config/app", (d) => {
            if (!d || String(d.domainActive || "").trim().toLowerCase() !== act) return null;
            const doms = (d.domains || []).map((x) => (x.host === act ? Object.assign({}, x, { ok: false, checked: at }) : x.host === pick ? Object.assign({}, x, { ok: true, checked: at }) : x));
            const dl = ((d.domainLog || []).concat(stamp + "  الحارس السحابي: الدومين (" + act + ") وقع واتبدّل بـ (" + pick + ")")).slice(-60);
            return { domains: doms, domainActive: pick, domainLog: dl };
          }), 20000, "domain-tx");
          if (done) {
            log("دومين الـQR", "الدومين (" + act + ") وقع واتبدّل تلقائي بـ (" + pick + ")");
            points.push(mk("domain", "دومين الـQR", used, pick, act, 2, "الدومين (" + act + ") وقع واتبدّل تلقائي بـ (" + pick + "). امسح القديم وضيف دومين بديل جديد"));
          } else points.push(mk("domain", "دومين الـQR", used, act, alts.join("، "), 1, "الدومين اتغيّر من مكان تاني أثناء الفحص، هيتعاد"));
        } else {
          await withTimeout(dataDb.tx("config/app", (d) => {
            if (!d || String(d.domainActive || "").trim().toLowerCase() !== act) return null;
            const doms = (d.domains || []).map((x) => (x.host === act ? Object.assign({}, x, { ok: false, checked: at }) : x));
            return { domains: doms };
          }), 20000, "domain-tx2").catch(() => {});
          log("دومين الـQR", "الدومين (" + act + ") مش بيفتح ومفيش بديل شغال: الـQR بيرجع للرابط الأساسي");
          points.push(mk("domain", "دومين الـQR", used, act, alts.join("، ") || "مفيش", 2, "الدومين (" + act + ") مش بيفتح ومفيش بديل شغال. الـQR بيرجع للرابط الأساسي لحد ما يرجع (مش هيتكسر). ضيف دومين بديل"));
        }
      }
    }
  } catch (e) { points.push(mk("domain", "دومين الـQR", "", "—", "—", 1, "تعذّر فحص الدومين (" + clean(e.message).slice(0, 60) + ")")); }

  // ------------------------------------------------ النسخ الاحتياطي (من ملفات المستودع نفسه)
  try {
    const st = io.readJson && io.readJson("backups/status.json");
    const used = "نسخة Firestore المشفّرة كل 6 ساعات";
    if (!st) points.push(mk("backup", "النسخ الاحتياطي", used, "—", "—", 1, "لسه مفيش نسخة: شغّل Filmko cloud backup من Actions"));
    else if (!st.ok) points.push(mk("backup", "النسخ الاحتياطي", used, "GitHub", "—", 1, "آخر نسخة فشلت: " + clean(st.err || "").slice(0, 80)));
    else if (at - Number(st.at || 0) > 14 * 3600 * 1000) points.push(mk("backup", "النسخ الاحتياطي", used, "GitHub", "—", 1, "النسخ الاحتياطي ساكت من أكتر من 14 ساعة"));
    else points.push(mk("backup", "النسخ الاحتياطي", used, "GitHub", "—", 0, "آخر نسخة سليمة"));
  } catch (_) {}

  return finish(io, points, logs, streaks, prevSig, dataDb, at, prev);
}

async function finish(io, points, logs, streaks, prevSig, dataDb, at, prev) {
  const sig = {};
  for (const p of points) {
    sig[p.key] = p.level + "|" + p.note;
    const old = prevSig[p.key];
    if (old !== undefined && old !== sig[p.key] && p.level >= 1 && !logs.some((l) => l.text && p.note.indexOf(l.text.slice(0, 20)) === 0)) {
      logs.push({ at, area: p.title, text: clean(p.note) });
    } else if (old !== undefined && old !== sig[p.key] && p.level === 0 && old.charAt(0) !== "0") {
      logs.push({ at, area: p.title, text: "رجع سليم: " + clean(p.note) });
    }
  }
  const status = {
    v: VER, at, by: "cloud", run: String(io.runId || ""), points, streaks, sig,
    notices: points.filter((p) => p.level >= 1).map((p) => ({ key: p.key, level: p.level, text: p.note }))
  };
  const targets = [];
  if (io.primary) targets.push(io.primary);
  if (io.alt) targets.push(io.alt);
  let wrote = 0;
  for (const db of targets) {
    try {
      await withTimeout(db.set("sysguard/status", status), 15000, "status");
      for (const l of logs) await withTimeout(db.set("sysguard_log/" + l.at + "-" + Math.random().toString(36).slice(2, 7), { at: l.at, area: l.area, text: l.text, by: "cloud" }), 15000, "log");
      wrote++;
    } catch (_) { /* قاعدة واقعة: نكمل على التانية */ }
  }
  return { status, logs, wrote };
}

// ----------------------------------------------------------------------------- التشغيل الفعلي
async function main() {
  const admin = require("firebase-admin");
  const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch (_) { return null; } };
  const saP = parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  const saA = parse(process.env.ALT_FIREBASE_SERVICE_ACCOUNT);
  if (!saP) { console.error("FIREBASE_SERVICE_ACCOUNT مش مضبوط في Secrets"); process.exit(1); }
  const mkApp = (sa, name) => admin.initializeApp({ credential: admin.credential.cert(sa) }, name);
  const adapt = (app, sa) => {
    const f = admin.firestore(app);
    return {
      project: sa.project_id || "",
      async get(p) { const d = await f.doc(p).get(); return d.exists ? d.data() : null; },
      async set(p, o) { await f.doc(p).set(o, { merge: false }); },
      async tx(p, fn) {
        return f.runTransaction(async (t) => {
          const d = await t.get(f.doc(p));
          const out = fn(d.exists ? d.data() : null);
          if (!out) return false;
          t.set(f.doc(p), out, { merge: true });
          return true;
        });
      }
    };
  };
  const appP = mkApp(saP, "p");
  const appA = saA ? mkApp(saA, "a") : null;
  const src = fs.existsSync("firestore.rules") ? fs.readFileSync("firestore.rules", "utf8").replace(/\r/g, "").trim() : "";
  const apps = { primary: appP, alt: appA };
  const rules = src ? {
    async check(which) {
      const cur = await admin.securityRules(apps[which]).getFirestoreRuleset();
      return { same: (cur.source || []).map((x) => x.content).join("\n").replace(/\r/g, "").trim() === src };
    },
    async publish(which) { await admin.securityRules(apps[which]).releaseFirestoreRulesetFromSource(src); }
  } : null;
  const io = {
    primary: adapt(appP, saP),
    alt: appA ? adapt(appA, saA) : null,
    status: httpStatus,
    rules,
    runId: process.env.GITHUB_RUN_ID || "",
    readJson(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (_) { return null; } }
  };
  const r = await run(io);
  const bad = r.status.points.filter((p) => p.level >= 1).length;
  console.log("sys_watch: " + r.status.points.length + " نقطة، " + bad + " فيها تنبيه، " + r.logs.length + " سطر سجل، كتابة على " + r.wrote + " قاعدة");
  for (const p of r.status.points) console.log(" - [" + p.level + "] " + p.title + ": " + p.note);
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error("sys_watch فشل: " + clean(e && e.message)); process.exit(1); });
module.exports = { run, clean };
