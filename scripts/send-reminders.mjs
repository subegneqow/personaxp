// PersonaXP hatırlatma göndericisi — GitHub Actions'ta her 15 dakikada bir çalışır.
// Her kullanıcının ayarladığı saatlerde, o gün YAPILMAMIŞ rutin/görev varsa telefonuna bildirim gönderir.
import admin from "firebase-admin";

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");
if (!sa.project_id) { console.error("FIREBASE_SERVICE_ACCOUNT secret eksik"); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const fcm = admin.messaging();

const WINDOW_MIN = 180; // GitHub zamanlayıcısı gecikebilir: saatten sonraki 3 saat içinde bir kez gönder
const DRY = process.env.DRY_RUN === "1";

function localParts(tz) {
    const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, min: (parseInt(p.hour) % 24) * 60 + parseInt(p.minute) };
}

function buildMessage(st, today, hour) {
    const routines = (st.routines || []).filter(r => r.lastCompletedDate !== today);
    const tasks = (st.directives || []).filter(d => d.due && d.due <= today && !d.penalized);
    const streak = st.streak || {};
    const streakDone = streak.lastActiveDate === today && streak.dailyCompleted;
    // Seri iki şartla sayılıyor: bugünün günlüğü + günlük minimum XP (her tamamlanan gün artar)
    const journalDone = st.journalXpDate === today;
    const dm = st.dailyMin || {};
    const minXp = dm.raisedOn === today && dm.lastMet?.date === today ? dm.lastMet.min : (dm.value || 80);
    const earned = (st.actionLogs || []).filter(l => l.dateStr === today && (Number(l.xp) || 0) > 0).reduce((a, l) => a + Number(l.xp), 0);
    const xpShort = Math.max(0, minXp - earned);
    if (!routines.length && !tasks.length && streakDone) return null; // her şey tamam, rahatsız etme
    const name = st.customName || "Alp";
    const risk = tasks.reduce((a, d) => a + 2 * (d.xp || 0), 0);
    const late = hour >= 20;
    // Akşam: günün şartları tamamlanmadıysa en önemli hatırlatma bu, çünkü seri ona bağlı
    if (late && !streakDone && (!journalDone || xpShort)) {
        const cur = streak.current || 0;
        const need = [!journalDone ? "günlüğünü yaz" : "", xpShort ? `${xpShort} XP daha kazan (${earned}/${minXp})` : ""].filter(Boolean).join(" ve ");
        const extra = tasks.length ? ` · ${tasks.length} görev de bekliyor (−${risk} XP riski)` : routines.length ? ` · ${routines.length} rutin kaldı` : "";
        return {
            title: cur > 0 ? `🔥 ${cur} günlük serin tehlikede` : `⚡ ${name}, günü tamamla`,
            body: `Gece yarısına kadar ${need}.${extra}`
        };
    }
    if (tasks.length && (late || !routines.length)) {
        const list = tasks.slice(0, 2).map(d => d.text).join(", ") + (tasks.length > 2 ? ` +${tasks.length - 2}` : "");
        return {
            title: late ? `⏳ Gün bitmeden: −${risk} XP riski` : `🎯 Bugünün görevleri bekliyor`,
            body: `${list}${late ? " — gece yarısı süre doluyor." : ""}`
        };
    }
    if (routines.length) {
        const list = routines.slice(0, 3).map(r => r.text).join(", ") + (routines.length > 3 ? ` +${routines.length - 3}` : "");
        const title = !streakDone && (streak.current || 0) > 0 && late ? `🔥 ${streak.current} günlük serin tehlikede!`
            : hour < 12 ? `☀️ Günaydın ${name}, güne bir rutinle başla` : `⏰ ${name}, rutin zamanı`;
        return { title, body: `Kalan: ${list}${tasks.length ? ` · ${tasks.length} görev` : ""}` };
    }
    return { title: `🔥 Serini koru, ${name}!`, body: "Bugün henüz hiçbir şey kaydetmedin. Küçük bir adım yeter." };
}

const snap = await db.collectionGroup("profile").get();
let sent = 0;
for (const doc of snap.docs) {
    if (doc.id !== "userData") continue;
    const st = doc.data();
    const rem = st.reminders || {};
    const tokens = (rem.tokens || []).filter(Boolean);
    if (!rem.enabled || !tokens.length || !(rem.times || []).length) continue;
    const tz = rem.tz || "Europe/Istanbul";
    const now = localParts(tz);
    const stateRef = doc.ref.parent.doc("reminderState"); // ayrı belge: istemci userData'yı üzerine yazsa da kaybolmaz
    const state = (await stateRef.get()).data() || {};
    const lastSent = state.lastSent || {};
    // Saatler sıklaşınca pencereler çakışmasın: her saat bir sonrakine (en çok 3 saat) kadar geçerli.
    // GitHub gecikirse kaçırılanların hepsini değil, sadece en sonuncusunu gönder.
    const times = [...new Set(rem.times)].map(t => { const [h, m] = String(t).split(":").map(Number); return { t, min: h * 60 + (m || 0) }; }).sort((a, b) => a.min - b.min);
    const due = times.filter((x, i) => {
        const end = Math.min(x.min + WINDOW_MIN, i + 1 < times.length ? times[i + 1].min : 24 * 60);
        return now.min >= x.min && now.min < end && lastSent[x.t] !== now.date;
    });
    if (due.length) {
        times.filter(x => x.min <= now.min).forEach(x => { lastSent[x.t] = now.date; });
        const t = due[due.length - 1].t, key = t;
        const msg = buildMessage(st, now.date, Math.floor(now.min / 60));
        if (!msg) console.log(`${doc.ref.path} ${t}: her şey tamam, gönderilmedi`);
        else {
            console.log(`${doc.ref.path} ${t}: ${msg.title} — ${msg.body}`);
            if (!DRY) {
                const res = await fcm.sendEachForMulticast({
                    tokens,
                    data: { title: msg.title, body: msg.body, tag: `personaxp-${key}`, link: "https://subegneqow.github.io/personaxp/" },
                    webpush: { headers: { Urgency: "high", TTL: "3600" } }
                });
                sent += res.successCount;
                res.responses.forEach((r, i) => { if (!r.success) console.warn("token hatası:", tokens[i].slice(0, 12), r.error?.code); });
            }
        }
    }
    // Takvim planları: "X dk önce hatırlat" seçilmişse, vakti geldiğinde (15 dk'lık çalışma aralığıyla) bir kez
    for (const pl of (st.plans || [])) {
        if (pl.remind === null || pl.remind === undefined || pl.date !== now.date) continue;
        const [h, m] = String(pl.start).split(":").map(Number), at = h * 60 + m - Number(pl.remind), key = "plan:" + pl.id;
        if (now.min < at || now.min > h * 60 + m + 30 || lastSent[key]) continue;
        lastSent[key] = now.date;
        const title = `${pl.icon || "📌"} ${pl.title} ${Number(pl.remind) ? `${pl.remind} dk sonra` : "şimdi"}`;
        const body = `${pl.start}–${pl.end || ""}`.replace(/–$/, "");
        console.log(`${doc.ref.path} plan: ${title}`);
        if (!DRY) { const res = await fcm.sendEachForMulticast({ tokens, data: { title, body, tag: "personaxp-" + key, link: "https://subegneqow.github.io/personaxp/" }, webpush: { headers: { Urgency: "high", TTL: "3600" } } }); sent += res.successCount; }
    }
    for (const k of Object.keys(lastSent)) if (k.startsWith("plan:") && lastSent[k] < now.date) delete lastSent[k]; // eski plan kayıtlarını temizle
    // 21:30'dan sonra: o gün hiç muhasebe kaydı yoksa "bugün ne harcadın?" (günde bir kez)
    const moneyDays = st.money?.logDays || [];
    if (st.money?.reminder !== false && now.min >= 21 * 60 + 30 && lastSent.money !== now.date && !moneyDays.includes(now.date)) {
        lastSent.money = now.date;
        const streakN = (() => { const set = new Set(moneyDays); let n = 0; const d = new Date(now.date + "T12:00:00"); d.setDate(d.getDate() - 1); while (set.has(d.toISOString().slice(0, 10))) { n++; d.setDate(d.getDate() - 1); } return n; })();
        const title = streakN ? `💰 ${streakN} günlük muhasebe serin bekliyor` : "💰 Bugün ne harcadın?";
        const body = "30 saniye: harcamalarını gir ya da \"bugün harcamadım\" de (+5 XP).";
        console.log(`${doc.ref.path} para: ${title}`);
        if (!DRY) {
            const res = await fcm.sendEachForMulticast({ tokens, data: { title, body, tag: "personaxp-money", link: "https://subegneqow.github.io/personaxp/" }, webpush: { headers: { Urgency: "high", TTL: "3600" } } });
            sent += res.successCount;
        }
    }
    if (!DRY) await stateRef.set({ lastSent }, { merge: true });
}
console.log(`Bitti. Gönderilen bildirim: ${sent}`);
