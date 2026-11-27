// نشر قواعد Firestore (firestore.rules) من المستودع للمشروع، ثم التحقق بقراءتها من جديد ومقارنتها.
// بيشتغل على GitHub Actions بحساب الخدمة FIREBASE_SERVICE_ACCOUNT اللي دخّله المستخدم في التطبيق. النتيجة في backups/rules-status.json
const admin = require("firebase-admin");
const fs = require("fs");
(async () => {
  fs.mkdirSync("backups", { recursive: true });
  const st = { at: Date.now() };
  try {
    if (!fs.existsSync("firestore.rules")) throw new Error("firestore.rules مش موجود في المستودع");
    const src = fs.readFileSync("firestore.rules", "utf8");
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    const sr = admin.securityRules();
    await sr.releaseFirestoreRulesetFromSource(src);
    const cur = await sr.getFirestoreRuleset();
    const live = (cur.source || []).map((f) => f.content).join("\n").replace(/\r/g, "").trim();
    st.verified = live === src.replace(/\r/g, "").trim();
    st.ok = st.verified;
    st.project = admin.app().options.projectId || "";
    if (!st.verified) st.err = "القواعد المنشورة مختلفة عن الملف";
    // نفس القواعد على المشروع البديل (لو ALT_FIREBASE_SERVICE_ACCOUNT مضبوط) مع تحقق مستقل
    if (process.env.ALT_FIREBASE_SERVICE_ACCOUNT) {
      try {
        const alt = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.ALT_FIREBASE_SERVICE_ACCOUNT)) }, "alt");
        const asr = admin.securityRules(alt);
        await asr.releaseFirestoreRulesetFromSource(src);
        const ac = await asr.getFirestoreRuleset();
        st.altVerified = (ac.source || []).map((x) => x.content).join("\n").replace(/\r/g, "").trim() === src.replace(/\r/g, "").trim();
        st.altProject = alt.options.projectId || "";
        if (!st.altVerified) st.err = (st.err ? st.err + " | " : "") + "القواعد على القاعدة البديلة غير مطابقة";
        st.ok = st.ok && st.altVerified;
      } catch (e) { st.altVerified = false; st.ok = false; st.err = (st.err ? st.err + " | " : "") + "البديلة: " + String(e.message || e).slice(0, 150); }
    }
  } catch (e) { st.ok = false; st.err = String(e.message || e).slice(0, 300); }
  fs.writeFileSync("backups/rules-status.json", JSON.stringify(st));
  process.exit(0);
})();
