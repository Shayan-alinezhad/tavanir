
let BOT_TOKEN = "";
let WEBHOOK_SECRET = "";
let TELEGRAM_SECRET_TOKEN = "";
let ADMIN_USERNAME = "admin";
let ADMIN_PASSWORD = "";
let TELEGRAM_API = "";
const SOURCE_URL = "https://baboliha.ir/";
const READER_PROXY = "https://r.jina.ai/";

function configure(env) {
  BOT_TOKEN = env.BOT_TOKEN || "";
  WEBHOOK_SECRET = env.WEBHOOK_SECRET || "";
  TELEGRAM_SECRET_TOKEN = env.TELEGRAM_SECRET_TOKEN || "";
  ADMIN_USERNAME = env.ADMIN_USERNAME || "admin";
  ADMIN_PASSWORD = env.ADMIN_PASSWORD || "";
  TELEGRAM_API = "https://api.telegram.org/bot" + BOT_TOKEN;
}

function assertAllowedUrl(u) {
  const host = new URL(u).hostname;
  const base = new URL(SOURCE_URL).hostname;
  if (host !== base && host !== `www.${base}`) {
    throw new Error(`Blocked outbound host: ${host}`);
  }
}

const OUTAGES_TTL_MS = 5 * 60 * 1000;
let outagesCache = { at: 0, data: null };
let outagesInflight = null;
async function getOutagesCached() {
  const now = Date.now();
  if (outagesCache.data && now - outagesCache.at < OUTAGES_TTL_MS) return outagesCache.data;
  if (outagesInflight) return outagesInflight;
  outagesInflight = (async () => {
    try {
      const data = await getOutages();
      if (data && data.length) outagesCache = { at: Date.now(), data };
      return (data && data.length) ? data : (outagesCache.data || data);
    } finally {
      outagesInflight = null;
    }
  })();
  return outagesInflight;
}

const RL_WINDOW_MS = 10000;
const RL_MAX = 8;
const rlMap = new Map();
function rateLimited(userId) {
  const now = Date.now();
  let e = rlMap.get(userId);
  if (!e || now - e.start >= RL_WINDOW_MS) e = { start: now, count: 0 };
  e.count += 1;
  rlMap.set(userId, e);
  if (rlMap.size > 5000) {
    for (const [k, v] of rlMap) if (now - v.start > RL_WINDOW_MS) rlMap.delete(k);
  }
  return e.count > RL_MAX;
}

const MAX_CITIES_PER_USER = 5;
const MAX_CODES_PER_USER = 10;
const MAX_SOURCE_PAGES = 15; // حداکثر تعداد صفحات سایت مرجع که خوانده می‌شود

// دو کران اعلان خودکار (هر دو در تنطیمات Worker ساخته می‌شوند)
const NIGHT_CRON = "0 22 * * *"; // ۰۱:۳۰ تهران — چک اول
const MORNING_CRON = "30 3 * * *"; // ۰۷:۰۰ تهران — چک دوم

let lastSourceDebug = {
  status: 0, htmlLength: 0, textLength: 0, sample: "",
  startCount: 0, locationCount: 0, babolCount: 0, codeCount: 0,
  finalUrl: "", redirectCount: 0, rawSample: ""
};

const CITIES = [
  "آمل", "بابل", "بابلسر", "بهشهر", "جویبار", "ساری", "سوادکوه",
  "سوادکوه شمالی", "سیمرغ", "فریدون کنار", "قائمشهر", "میاندرود", "نکا", "گلوگاه"
];

const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: "📍 مکان من" }, { text: "📋 مشاهده لیست خاموشی" }],
    [{ text: "🔎 جستجو" }, { text: "🏙 شهرهای من" }],
    [{ text: "🔔 اعلان خودکار" }, { text: "ℹ️ راهنما" }]
  ],
  resize_keyboard: true,
  is_persistent: true,
  one_time_keyboard: false,
  input_field_placeholder: "یک گزینه از منو انتخاب کنید یا نام/کد منطقه را بفرستید…"
};

// ---------------------------------------------------------------------------
// ورودی Worker
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    configure(env);
    const url = new URL(request.url);

    if (!env.bargheto) {
      return json({ ok: false, error: "D1 binding با نام bargheto تنظیم نشده است." }, 500);
    }

    await ensureDatabase(env.bargheto);

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      if (!ADMIN_PASSWORD) return new Response("پنل مدیریت غیرفعال است.", { status: 503 });
      if (!isAdminAuthorized(request)) return adminUnauthorized();

      if (request.method === "GET" && url.pathname === "/admin") {
        return adminPanelResponse();
      }
      if (request.method === "GET" && url.pathname === "/admin/api/users") {
        return adminUsersResponse(url, env.bargheto);
      }
      if (request.method === "GET" && url.pathname === "/admin/export.csv") {
        return adminCsvResponse(url, env.bargheto);
      }
      if (request.method === "POST" && url.pathname === "/admin/api/broadcast") {
        return adminBroadcastResponse(request, env.bargheto);
      }
      return new Response("Not Found", { status: 404 });
    }

    // این آدرس را یک بار در مرورگر باز کنید تا Webhook ثبت شود:
    // https://YOUR-WORKER.workers.dev/setup
    if (request.method === "GET" && url.pathname === "/setup") {
      if (!BOT_TOKEN || !WEBHOOK_SECRET || !TELEGRAM_SECRET_TOKEN) {
        return json({ ok: false, error: "Secrets (BOT_TOKEN/WEBHOOK_SECRET/TELEGRAM_SECRET_TOKEN) تنظیم نشده‌اند." }, 500);
      }
      if (url.searchParams.get("secret") !== WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const webhookUrl = `${url.origin}/webhook/${WEBHOOK_SECRET}`;
      const bot = await telegram("getMe", {});
      await telegram("deleteWebhook", { drop_pending_updates: true });
      const result = await telegram("setWebhook", {
        url: webhookUrl,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
        secret_token: TELEGRAM_SECRET_TOKEN,
        max_connections: 40
      });
      await telegram("setMyCommands", {
        commands: [
          { command: "start", description: "باز کردن منوی اصلی" },
          { command: "help", description: "راهنمای ربات" },
          { command: "mycities", description: "شهرهای ذخیره‌شده" },
          { command: "setcity", description: "انتخاب و ذخیره شهرها" },
          { command: "myplace", description: "برنامه کدهای ثبت‌شده من" },
          { command: "list", description: "مشاهده لیست خاموشی هر شهر" },
          { command: "search", description: "جستجوی منطقه یا کد" },
          { command: "codes", description: "کدهای اعلان خودکار" },
          { command: "addcode", description: "ثبت کد برای اعلان شبانه" },
          { command: "alerts", description: "پنل اعلان خودکار" },
          { command: "test", description: "تست دریافت اطلاعات" }
        ]
      });
      return json({
        ok: true,
        bot: bot.result?.username,
        webhook: result,
        webhook_url: webhookUrl,
        cron_hint: "در تنظیمات Worker دو Cron Trigger بسازید: «0 22 * * *» (۰۱:۳۰ تهران) و «30 3 * * *» (۰۷:۰۰ تهران).",
        next_step: "حالا در تلگرام /start را ارسال کنید."
      });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }

    // اجرای دستی اعلان شبانه برای تست: /cron/run?secret=...
    if (request.method === "GET" && url.pathname === "/cron/run") {
      if (url.searchParams.get("secret") !== WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const force = url.searchParams.get("force") === "1";
      const slot = url.searchParams.get("slot") === "morning" ? "morning" : "night";
      const report = await runNightlyAlerts(env, { force, slot });
      return json({ ok: true, force, slot, ...report });
    }

    // پاک‌سازی حافطهٔ ارسال‌های قبلی (برای رفع مشکل «چیزی نمی‌فرستد»)
    if (request.method === "GET" && url.pathname === "/cron/reset") {
      if (url.searchParams.get("secret") !== WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      await safeRun(env.bargheto, "DELETE FROM sent_alerts");
      return json({ ok: true, cleared: "sent_alerts" });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Baboliha Telegram Bot is running. Open /setup once.", {
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    if (request.method === "POST" && url.pathname === `/webhook/${WEBHOOK_SECRET}`) {
      // فقط درخواست‌هایی که هدر محرمانهٔ تلگرام را دارند بپذیر (ضد جعل/هایجک)
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== TELEGRAM_SECRET_TOKEN) {
        return new Response("Forbidden", { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      ctx.waitUntil(handleUpdate(update, env));
      return new Response("OK");
    }

    return new Response("Not Found", { status: 404 });
  },

  // دو کران:
  //   0 22 * * *  → ۰۱:۳۰ تهران (چک شبانه — کارت فردا)
  //   30 3 * * *   → ۰۷:۰۰ تهران (چک دوم اگر شب برنامه نیامده بود)
  async scheduled(event, env, ctx) {
    configure(env);
    const slot = event?.cron === MORNING_CRON ? "morning" : "night";
    ctx.waitUntil((async () => {
      if (!env.bargheto) return;
      await ensureDatabase(env.bargheto);
      await runNightlyAlerts(env, { slot });
    })());
  }
};

// ---------------------------------------------------------------------------
// پنل مدیریت — احراز ��ویت
// ---------------------------------------------------------------------------
function isAdminAuthorized(request) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  try {
    const decoded = atob(header.slice(6));
    const separator = decoded.indexOf(":");
    if (separator < 0) return false;
    const username = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);
    return constantTimeEqual(username, ADMIN_USERNAME) &&
      constantTimeEqual(password, ADMIN_PASSWORD);
  } catch {
    return false;
  }
}

function constantTimeEqual(a, b) {
  const first = String(a);
  const second = String(b);
  let mismatch = first.length ^ second.length;
  const length = Math.max(first.length, second.length);
  for (let i = 0; i < length; i++) {
    mismatch |= (first.charCodeAt(i % Math.max(1, first.length)) || 0) ^
      (second.charCodeAt(i % Math.max(1, second.length)) || 0);
  }
  return mismatch === 0;
}

function adminUnauthorized() {
  return new Response("برای ورود به پنل، نام کاربری و رمز عبور مدیر را وارد کنید.", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Bargheto Admin", charset="UTF-8"',
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

// ---------------------------------------------------------------------------
// پنل مدیریت — داده‌ها
// ---------------------------------------------------------------------------
async function adminUsersResponse(url, db) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const city = (url.searchParams.get("city") || "").trim().slice(0, 50);
  const { where, bindings } = buildUserFilter(q, city);

  const statement = db.prepare(`
    SELECT
      u.telegram_id, u.username, u.first_name, u.alerts_enabled,
      u.created_at, u.updated_at,
      (SELECT GROUP_CONCAT(c.city, '، ') FROM user_cities c WHERE c.telegram_id = u.telegram_id) AS cities,
      (SELECT COUNT(*) FROM user_codes r WHERE r.telegram_id = u.telegram_id) AS region_count
    FROM bot_users u
    ${where}
    ORDER BY datetime(u.updated_at) DESC, u.telegram_id DESC
    LIMIT 500
  `);
  const usersResult = bindings.length
    ? await statement.bind(...bindings).all()
    : await statement.all();

  const stats = await db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM user_cities c WHERE c.telegram_id = u.telegram_id) THEN 1 ELSE 0 END) AS with_city,
      SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM user_cities c WHERE c.telegram_id = u.telegram_id) THEN 1 ELSE 0 END) AS without_city,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM user_codes r WHERE r.telegram_id = u.telegram_id) THEN 1 ELSE 0 END) AS with_region,
      SUM(CASE WHEN datetime(u.updated_at) >= datetime('now', '-1 day') THEN 1 ELSE 0 END) AS active_24h
    FROM bot_users u
  `).first();

  const cityResult = await db.prepare(`
    SELECT city, COUNT(*) AS user_count
    FROM user_cities
    GROUP BY city
    ORDER BY user_count DESC, city ASC
  `).all();

  const regionResult = await db.prepare(`
    SELECT code AS label, COUNT(*) AS user_count
    FROM user_codes
    GROUP BY code
    ORDER BY user_count DESC, code ASC
    LIMIT 12
  `).all();

  return json({
    ok: true,
    users: usersResult.results || [],
    stats: {
      total: Number(stats?.total || 0),
      withCity: Number(stats?.with_city || 0),
      withoutCity: Number(stats?.without_city || 0),
      withRegion: Number(stats?.with_region || 0),
      active24h: Number(stats?.active_24h || 0)
    },
    cities: cityResult.results || [],
    regions: regionResult.results || [],
    filters: { q, city },
    generatedAt: new Date().toISOString()
  });
}

function buildUserFilter(q, city) {
  const conditions = [];
  const bindings = [];

  if (q) {
    const like = `%${q}%`;
    conditions.push(`(
      CAST(u.telegram_id AS TEXT) LIKE ? OR
      COALESCE(u.username, '') LIKE ? OR
      COALESCE(u.first_name, '') LIKE ? OR
      COALESCE((SELECT GROUP_CONCAT(c.city, '،') FROM user_cities c WHERE c.telegram_id = u.telegram_id), '') LIKE ? OR
      COALESCE((SELECT GROUP_CONCAT(r.code, '،') FROM user_codes r WHERE r.telegram_id = u.telegram_id), '') LIKE ?
    )`);
    bindings.push(like, like, like, like, like);
  }
  if (city) {
    conditions.push("EXISTS (SELECT 1 FROM user_cities c WHERE c.telegram_id = u.telegram_id AND c.city = ?)");
    bindings.push(city);
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    bindings
  };
}

async function adminCsvResponse(url, db) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const city = (url.searchParams.get("city") || "").trim().slice(0, 50);
  const { where, bindings } = buildUserFilter(q, city);

  const statement = db.prepare(`
    SELECT
      u.telegram_id, u.username, u.first_name, u.alerts_enabled, u.created_at, u.updated_at,
      (SELECT GROUP_CONCAT(c.city, ' | ') FROM user_cities c WHERE c.telegram_id = u.telegram_id) AS cities,
      (SELECT GROUP_CONCAT(r.code, ' | ') FROM user_codes r WHERE r.telegram_id = u.telegram_id) AS regions
    FROM bot_users u
    ${where}
    ORDER BY datetime(u.updated_at) DESC
  `);
  const result = bindings.length ? await statement.bind(...bindings).all() : await statement.all();
  const rows = result.results || [];
  const csv = [
    ["telegram_id", "username", "first_name", "favorite_cities", "favorite_codes", "alerts_enabled", "created_at", "updated_at"],
    ...rows.map(row => [
      row.telegram_id, row.username, row.first_name,
      row.cities, row.regions, row.alerts_enabled,
      row.created_at, row.updated_at
    ])
  ].map(row => row.map(csvCell).join(",")).join("\n");

  return new Response("\uFEFF" + csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="bargheto-users.csv"',
      "Cache-Control": "no-store"
    }
  });
}

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// پنل مدیریت — اعلان سیستمی (Broadcast)
// ---------------------------------------------------------------------------
async function adminBroadcastResponse(request, db) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "داده ارسالی نامعتبر است." }, 400);
  }

  const text = String(payload?.text || "").trim();
  const audience = String(payload?.audience || "all");
  const city = String(payload?.city || "").trim();
  const pin = payload?.pin === true;

  if (!text) return json({ ok: false, error: "متن پیام خالی است." }, 400);
  if (text.length > 3500) return json({ ok: false, error: "متن پیام بیش از ۳۵۰۰ کاراکتر است." }, 400);

  const conditions = ["COALESCE(u.blocked, 0) = 0"];
  const bindings = [];

  if (audience === "with_city") {
    conditions.push("EXISTS (SELECT 1 FROM user_cities c WHERE c.telegram_id = u.telegram_id)");
  } else if (audience === "with_region") {
    conditions.push("EXISTS (SELECT 1 FROM user_codes r WHERE r.telegram_id = u.telegram_id)");
  } else if (audience === "city" && city) {
    conditions.push("EXISTS (SELECT 1 FROM user_cities c WHERE c.telegram_id = u.telegram_id AND c.city = ?)");
    bindings.push(city);
  } else if (audience === "active24h") {
    conditions.push("datetime(u.updated_at) >= datetime('now', '-1 day')");
  }

  const statement = db.prepare(`
    SELECT u.telegram_id FROM bot_users u
    WHERE ${conditions.join(" AND ")}
    ORDER BY u.telegram_id
  `);
  const result = bindings.length ? await statement.bind(...bindings).all() : await statement.all();
  const users = result.results || [];

  const body =
    `📢 <b>پیام سیستمی</b>\n` +
    `➖➖➖➖➖➖➖➖\n` +
    `${text}\n` +
    `➖➖➖➖➖➖➖➖\n` +
    `<i>مدیریت ربات قطعی برق</i>`;

  let sent = 0;
  let failed = 0;
  const blocked = [];

  for (const user of users) {
    try {
      const message = await sendMessage(user.telegram_id, body);
      sent++;
      if (pin) {
        try {
          await telegram("pinChatMessage", {
            chat_id: user.telegram_id,
            message_id: message.result?.message_id,
            disable_notification: true
          });
        } catch { /* پین کردن اختیاری است */ }
      }
    } catch (error) {
      failed++;
      if (/bot was blocked|user is deactivated|chat not found/i.test(String(error))) {
        blocked.push(user.telegram_id);
      }
    }
    // رعایت محدودیت ۳۰ پیام در ثانیه تلگرام
    if (sent % 20 === 0) await sleep(1000);
  }

  for (const id of blocked) {
    await db.prepare("UPDATE bot_users SET blocked = 1 WHERE telegram_id = ?").bind(id).run();
  }

  await db.prepare(`
    INSERT INTO broadcast_log (message, audience, total, sent, failed, created_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(text.slice(0, 1000), audience, users.length, sent, failed).run();

  return json({ ok: true, total: users.length, sent, failed, blocked: blocked.length });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function adminPanelResponse() {
  return new Response(adminPanelHtml(), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, private",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
    }
  });
}

function adminPanelHtml() {
  return `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>پنل مدیریت برق تو</title>
  <style>
    :root{color-scheme:light;--canvas:#fff;--surface:#f9f8f7;--surface2:#f0efed;--text:#2c2c2b;--muted:#74716c;--border:#e6e5e3;--blue:#2783de;--blueSoft:#e5f2fc;--green:#46a171;--greenSoft:#e8f1ec;--orange:#d5803b;--orangeSoft:#fbebde;--purple:#8a6ad1;--purpleSoft:#f0eafc;--shadow:0 1px 2px rgba(0,0,0,.05),0 4px 12px rgba(0,0,0,.04)}
    *{box-sizing:border-box} body{margin:0;background:var(--canvas);color:var(--text);font-family:Tahoma,Arial,sans-serif;font-size:16px;line-height:1.5}
    button,input,select,textarea{font:inherit} button,a,input,select,textarea{outline:none} :focus-visible{box-shadow:0 0 0 3px rgba(39,131,222,.25)}
    .shell{max-width:1120px;margin:auto;padding:32px 24px 56px}
    .topbar{display:flex;align-items:center;justify-content:space-between;gap:24px;margin-bottom:32px}
    .brand{display:flex;align-items:center;gap:14px}.logo{width:48px;height:48px;border-radius:12px;background:var(--blue);display:grid;place-items:center;color:#fff;font-size:24px;box-shadow:var(--shadow)}
    h1{font-size:28px;line-height:1.25;margin:0 0 4px}.subtitle{margin:0;color:var(--muted);font-size:14px}
    .github{color:var(--blue);text-decoration:none;font-size:14px;font-weight:700;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:#fff}
    .stats{display:grid;grid-template-columns:repeat(5,1fr);gap:14px;margin-bottom:24px}
    .stat{border:1px solid var(--border);border-radius:12px;padding:18px;background:#fff;min-height:112px}.stat.primary{background:var(--blueSoft);border-color:#c9e4f8}.stat.positive{background:var(--greenSoft);border-color:#d4e8dc}.stat.attention{background:var(--orangeSoft);border-color:#f0d8c4}.stat.violet{background:var(--purpleSoft);border-color:#e0d5f7}
    .stat-label{color:var(--muted);font-size:14px}.stat-value{display:block;font-size:28px;line-height:1.2;margin-top:12px;font-weight:800}.stat-note{color:var(--muted);font-size:12px;margin-top:4px}
    .controls{display:grid;grid-template-columns:minmax(240px,1fr) 220px auto auto;gap:12px;padding:16px;border:1px solid var(--border);border-radius:12px;background:var(--surface);margin-bottom:24px}
    .field{position:relative}.field input,.field select{width:100%;height:46px;border:1px solid var(--border);border-radius:8px;background:#fff;color:var(--text);padding:0 14px}.field input{padding-right:42px}.search-icon{position:absolute;right:14px;top:11px;color:var(--muted)}
    .btn{height:46px;border-radius:8px;border:1px solid var(--border);padding:0 16px;background:#fff;color:var(--text);cursor:pointer;font-weight:700;white-space:nowrap}.btn:hover{background:var(--surface2)}.btn.primary{background:var(--blue);border-color:var(--blue);color:#fff}.btn.primary:hover{filter:brightness(.96)}.btn.violet{background:var(--purple);border-color:var(--purple);color:#fff}.btn:disabled{opacity:.55;cursor:not-allowed}
    .panel{border:1px solid var(--border);border-radius:12px;background:#fff;overflow:hidden;margin-bottom:24px}.panel-head{display:flex;justify-content:space-between;align-items:center;padding:18px 20px;border-bottom:1px solid var(--border)}.panel-head h2{font-size:18px;margin:0}.result-count{font-size:13px;color:var(--muted)}
    .broadcast{padding:18px 20px;display:grid;gap:14px}
    .broadcast textarea{width:100%;min-height:130px;border:1px solid var(--border);border-radius:8px;padding:12px 14px;resize:vertical;background:#fff;color:var(--text)}
    .broadcast-row{display:grid;grid-template-columns:220px 220px auto auto;gap:12px;align-items:center}
    .broadcast-row select{height:46px;border:1px solid var(--border);border-radius:8px;background:#fff;color:var(--text);padding:0 12px}
    .hint{color:var(--muted);font-size:13px}.status{font-size:14px;font-weight:700}.status.ok{color:var(--green)}.status.err{color:#c0492f}
    .check{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--muted)}
    .layout{display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:24px;align-items:start}
    .table-wrap{overflow:auto}.users{width:100%;border-collapse:collapse;min-width:860px}.users th,.users td{text-align:right;padding:14px 16px;border-bottom:1px solid var(--border);vertical-align:middle}.users th{font-size:13px;color:var(--muted);font-weight:700;background:var(--surface);position:sticky;top:0}.users tr:last-child td{border-bottom:0}.users tbody tr:hover{background:#fbfbfa}
    .person{display:flex;align-items:center;gap:10px}.avatar{width:36px;height:36px;border-radius:50%;display:grid;place-items:center;background:var(--blueSoft);color:var(--blue);font-weight:800}.name{font-weight:700}.username,.id,.date{font-size:13px;color:var(--muted);direction:ltr;text-align:right}
    .city{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:999px;background:var(--greenSoft);color:#2d7651;font-size:13px;font-weight:700;margin:2px 2px 2px 0}.city.empty{background:var(--surface2);color:var(--muted)}.tag{display:inline-flex;padding:4px 9px;border-radius:999px;background:var(--purpleSoft);color:#6a4fb5;font-size:13px;font-weight:700}
    .cities{padding:8px 20px 18px}.city-row{padding:12px 0;border-bottom:1px solid var(--border)}.city-row:last-child{border-bottom:0}.city-meta{display:flex;justify-content:space-between;font-size:14px;margin-bottom:8px}.bar{height:7px;border-radius:99px;background:var(--surface2);overflow:hidden}.bar span{display:block;height:100%;background:var(--blue);border-radius:inherit}.empty-state{padding:56px 24px;text-align:center;color:var(--muted)}.empty-icon{font-size:36px;margin-bottom:10px}.loading{opacity:.55;pointer-events:none}
    .footer{margin-top:32px;text-align:center;color:var(--muted);font-size:13px}.footer a{color:var(--blue);text-decoration:none}
    @media(max-width:900px){.stats{grid-template-columns:repeat(2,1fr)}.layout{grid-template-columns:1fr}.controls,.broadcast-row{grid-template-columns:1fr 1fr}.controls .btn{width:100%}}
    @media(max-width:560px){.shell{padding:24px 16px 40px}.topbar{align-items:flex-start}.github{display:none}h1{font-size:23px}.stats{gap:10px}.stat{padding:14px;min-height:98px}.stat-value{font-size:25px}.controls,.broadcast-row{grid-template-columns:1fr;padding:12px}.panel-head{padding:16px}.cities{padding-inline:16px}}
    @media(prefers-color-scheme:dark){:root{color-scheme:dark;--canvas:#191919;--surface:#202020;--surface2:#383836;--text:#fff;--muted:rgba(255,255,255,.65);--border:rgba(255,255,255,.2);--blue:#5e9fe8;--blueSoft:rgba(94,159,232,.12);--green:#72bc8f;--greenSoft:rgba(114,188,143,.12);--orange:#de9255;--orangeSoft:rgba(222,146,85,.12);--purple:#a98ce8;--purpleSoft:rgba(169,140,232,.12)}.stat,.panel,.field input,.field select,.btn,.github,.broadcast textarea,.broadcast-row select{background:#202020}.users tbody tr:hover{background:#252525}}
  </style>
</head>
<body>
  <main class="shell" id="app">
    <header class="topbar">
      <div class="brand"><div class="logo" aria-hidden="true">⚡</div><div><h1>پنل مدیریت برق تو</h1><p class="subtitle">کاربران، شهرها، کدهای اعلان خودکار و اعلان   یستمی</p></div></div>
      <a class="github" href="https://github.com/Shayan-alinezhad" target="_blank" rel="noreferrer">GitHub · Cloner</a>
    </header>

    <section class="stats" aria-label="آمار کاربران">
      <article class="stat primary"><span class="stat-label">کل کاربران</span><strong class="stat-value" id="total">—</strong><div class="stat-note">عضو ثبت‌شده در D1</div></article>
      <article class="stat positive"><span class="stat-label">دارای شهر</span><strong class="stat-value" id="withCity">—</strong><div class="stat-note">حداقل یک شهر موردعلاقه</div></article>
      <article class="stat violet"><span class="stat-label">دارای کد</span><strong class="stat-value" id="withRegion">—</strong><div class="stat-note">اعلان خودکار شبانه</div></article>
      <article class="stat attention"><span class="stat-label">بدون شهر</span><strong class="stat-value" id="withoutCity">—</strong><div class="stat-note">در انتظار انتخاب شهر</div></article>
      <article class="stat"><span class="stat-label">فعال در ۲۴ ساعت</span><strong class="stat-value" id="active24h">—</strong><div class="stat-note">براساس آخرین تعامل</div></article>
    </section>

    <section class="panel">
      <div class="panel-head"><h2>📢 اعلان سیستمی</h2><span class="hint">ارسال پیام دلخواه به کاربران ربات</span></div>
      <div class="broadcast">
        <textarea id="broadcastText" placeholder="متن پیام… (تگ‌های ساده HTML مثل &lt;b&gt;پررنگ&lt;/b&gt; پشتیبانی می‌شود)"></textarea>
        <div class="broadcast-row">
          <select id="audience" aria-label="مخاطبان پیام">
            <option value="all">همه کاربران</option>
            <option value="with_city">فقط دارای شهر موردعلاقه</option>
            <option value="with_region">فقط دارای کد موردعلاقه</option>
            <option value="active24h">فعال در ۲۴ ساعت اخیر</option>
            <option value="city">کاربران یک شهر خاص</option>
          </select>
          <select id="audienceCity" aria-label="شهر مخاطب" disabled><option value="">انتخاب شهر…</option></select>
          <label class="check"><input type="checkbox" id="pinMessage"> پین کردن پیام</label>
          <button class="btn violet" id="sendBroadcast" type="button">ارسال پیام</button>
        </div>
        <div class="hint" id="broadcastStatus">آماده ارسال.</div>
      </div>
    </section>

    <section class="controls" aria-label="فیلتر کاربران">
      <label class="field"><span class="search-icon">⌕</span><input id="query" type="search" autocomplete="off" placeholder="جست‌وجوی نام، آیدی، یوزرنیم، شهر یا کد" aria-label="جست‌وجوی کاربران"></label>
      <label class="field"><select id="cityFilter" aria-label="فیلتر شهر"><option value="">همه شهرها</option></select></label>
      <button class="btn primary" id="refresh" type="button">به‌روزرسانی</button>
      <button class="btn" id="export" type="button">دریافت CSV</button>
    </section>

    <section class="layout">
      <div class="panel">
        <div class="panel-head"><h2>فهرست کاربران</h2><span class="result-count" id="resultCount">در حال دریافت…</span></div>
        <div class="table-wrap"><table class="users"><thead><tr><th>کاربر</th><th>شناسه تلگرام</th><th>شهرهای موردعلاقه</th><th>کدها</th><th>اعلان</th><th>آخرین فعالیت</th></tr></thead><tbody id="userRows"></tbody></table><div class="empty-state" id="empty" hidden><div class="empty-icon">⌕</div><strong>کاربری پیدا نشد</strong><div>فیلترها را تغییر دهید و دوباره تلاش کنید.</div></div></div>
      </div>
      <aside>
        <div class="panel"><div class="panel-head"><h2>توزیع شهرها</h2></div><div class="cities" id="cityStats"><div class="empty-state">در حال دریافت…</div></div></div>
        <div class="panel"><div class="panel-head"><h2>کدهای پرطرفدار</h2></div><div class="cities" id="regionStats"><div class="empty-state">در حال دریافت…</div></div></div>
      </aside>
    </section>
    <footer class="footer">طراحی و برنامه‌نویسی توسط <a href="https://github.com/Shayan-alinezhad" target="_blank" rel="noreferrer">Cloner</a></footer>
  </main>
  <script>
    (function(){
      var app=document.getElementById('app'),query=document.getElementById('query'),cityFilter=document.getElementById('cityFilter'),audience=document.getElementById('audience'),audienceCity=document.getElementById('audienceCity'),timer;
      function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
      function digits(v){return new Intl.NumberFormat('fa-IR').format(Number(v||0))}
      function formatDate(v){if(!v)return '—';var d=new Date(String(v).replace(' ','T')+'Z');return isNaN(d)?esc(v):new Intl.DateTimeFormat('fa-IR',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Tehran'}).format(d)}
      function initials(user){var source=user.first_name||user.username||'?';return esc(source.trim().charAt(0).toUpperCase())}
      function cityChips(value){if(!value)return '<span class="city empty">انتخا���� نشده</span>';return String(value).split('،').map(function(c){return '<span class="city">⌖ '+esc(c.trim())+'</span>'}).join('')}
      function renderUsers(users){var body=document.getElementById('userRows'),empty=document.getElementById('empty');body.innerHTML='';empty.hidden=users.length>0;users.forEach(function(u){var tr=document.createElement('tr');var username=u.username?'@'+u.username:'بدون یوزرنیم';tr.innerHTML='<td><div class="person"><span class="avatar">'+initials(u)+'</span><div><div class="name">'+esc(u.first_name||'بدون نام')+'</div><div class="username">'+esc(username)+'</div></div></div></td><td><div class="id">'+esc(u.telegram_id)+'</div></td><td>'+cityChips(u.cities)+'</td><td><span class="tag">'+digits(u.region_count)+' منطقه</span></td><td>'+(Number(u.alerts_enabled)?'🔔 روشن':'🔕 خاموش')+'</td><td><div class="date">'+formatDate(u.updated_at)+'</div></td>';body.appendChild(tr)})}
      function renderBars(target,items,labelKey,total,suffix){var box=document.getElementById(target);box.innerHTML='';if(!items.length){box.innerHTML='<div class="empty-state">داده‌ای ثبت نشده است.</div>';return}items.forEach(function(c){var pct=total?Math.round(Number(c.user_count)*100/total):0;var row=document.createElement('div');row.className='city-row';row.innerHTML='<div class="city-meta"><strong>'+esc(c[labelKey])+'</strong><span>'+digits(c.user_count)+' '+suffix+'</span></div><div class="bar"><span style="width:'+Math.max(3,pct)+'%"></span></div>';box.appendChild(row)})}
      function syncCities(cities){var selected=cityFilter.value,selected2=audienceCity.value;cityFilter.innerHTML='<option value="">همه شهرها</option>';audienceCity.innerHTML='<option value="">انتخاب شهر…</option>';cities.forEach(function(c){var o1=document.createElement('option');o1.value=c.city;o1.textContent=c.city+' · '+digits(c.user_count);cityFilter.appendChild(o1);var o2=document.createElement('option');o2.value=c.city;o2.textContent=c.city;audienceCity.appendChild(o2)});cityFilter.value=selected;audienceCity.value=selected2}
      async function load(){app.classList.add('loading');var params=new URLSearchParams();if(query.value.trim())params.set('q',query.value.trim());if(cityFilter.value)params.set('city',cityFilter.value);try{var response=await fetch('/admin/api/users?'+params.toString(),{cache:'no-store'});if(!response.ok)throw new Error('HTTP '+response.status);var data=await response.json();document.getElementById('total').textContent=digits(data.stats.total);document.getElementById('withCity').textContent=digits(data.stats.withCity);document.getElementById('withRegion').textContent=digits(data.stats.withRegion);document.getElementById('withoutCity').textContent=digits(data.stats.withoutCity);document.getElementById('active24h').textContent=digits(data.stats.active24h);document.getElementById('resultCount').textContent=digits(data.users.length)+' نتیجه';renderUsers(data.users);renderBars('cityStats',data.cities,'city',data.stats.withCity,'کاربر');renderBars('regionStats',data.regions,'label',data.stats.withRegion,'کاربر');syncCities(data.cities)}catch(error){document.getElementById('resultCount').textContent='خطا در دریافت اطلاعات';document.getElementById('userRows').innerHTML='<tr><td colspan="6"><div class="empty-state">ارتباط با دیتابیس برقرار نشد.</div></td></tr>'}finally{app.classList.remove('loading')}}
      audience.addEventListener('change',function(){audienceCity.disabled=audience.value!=='city'});
      document.getElementById('sendBroadcast').addEventListener('click',async function(){
        var button=this,textarea=document.getElementById('broadcastText'),status=document.getElementById('broadcastStatus');
        var text=textarea.value.trim();
        if(!text){status.className='status err';status.textContent='متن پیام را بنویسید.';return}
        if(!confirm('پیام برای کاربران انتخاب‌شده ارسال شود؟'))return;
        button.disabled=true;status.className='hint';status.textContent='در حال ارسال…';
        try{
          var response=await fetch('/admin/api/broadcast',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:text,audience:audience.value,city:audienceCity.value,pin:document.getElementById('pinMessage').checked})});
          var data=await response.json();
          if(!data.ok)throw new Error(data.error||'خطا');
          status.className='status ok';status.textContent='ارسال شد ✅  موفق: '+digits(data.sent)+' · ناموفق: '+digits(data.failed)+' · کل: '+digits(data.total);
          textarea.value='';
        }catch(error){status.className='status err';status.textContent='خطا در ارسال: '+error.message}
        finally{button.disabled=false;load()}
      });
      query.addEventListener('input',function(){clearTimeout(timer);timer=setTimeout(load,350)});cityFilter.addEventListener('change',load);document.getElementById('refresh').addEventListener('click',load);document.getElementById('export').addEventListener('click',function(){var params=new URLSearchParams();if(query.value.trim())params.set('q',query.value.trim());if(cityFilter.value)params.set('city',cityFilter.value);location.href='/admin/export.csv?'+params.toString()});load();
    })();
  </script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// دیتابیس
// ---------------------------------------------------------------------------
async function ensureDatabase(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS bot_users (
      telegram_id INTEGER PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      city TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await safeRun(db, "ALTER TABLE bot_users ADD COLUMN alerts_enabled INTEGER NOT NULL DEFAULT 1");
  await safeRun(db, "ALTER TABLE bot_users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0");
  await safeRun(db, "ALTER TABLE bot_users ADD COLUMN last_query TEXT");
  await safeRun(db, "ALTER TABLE bot_users ADD COLUMN pending_action TEXT");

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS user_cities (
      telegram_id INTEGER NOT NULL,
      city TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (telegram_id, city)
    )
  `).run();

  // کدهای موردعلاقه — مبنای اعلان خودکار شبانه
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS user_codes (
      telegram_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (telegram_id, code)
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS sent_alerts (
      telegram_id INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (telegram_id, fingerprint)
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS broadcast_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      audience TEXT,
      total INTEGER,
      sent INTEGER,
      failed INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // انتقال داده‌های نسخه‌های قبلی
  await safeRun(db, `
    INSERT OR IGNORE INTO user_cities (telegram_id, city)
    SELECT telegram_id, TRIM(city) FROM bot_users
    WHERE city IS NOT NULL AND TRIM(city) <> ''
  `);
  await safeRun(db, `
    INSERT OR IGNORE INTO user_codes (telegram_id, code)
    SELECT telegram_id, label FROM user_regions WHERE kind = 'code'
  `);
}

async function safeRun(db, sql) {
  try {
    await db.prepare(sql).run();
  } catch { /* ستون، ایندکس یا جدول از قبل وجود دارد */ }
}

async function upsertUser(db, user) {
  if (!user?.id) return;
  await db.prepare(`
    INSERT INTO bot_users (telegram_id, username, first_name, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(telegram_id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name,
      blocked = 0,
      updated_at = CURRENT_TIMESTAMP
  `).bind(user.id, user.username || null, user.first_name || null).run();
}

async function getUserRow(db, telegramId) {
  return db.prepare(
    "SELECT telegram_id, alerts_enabled, pending_action, last_query FROM bot_users WHERE telegram_id = ?"
  ).bind(telegramId).first();
}

async function setPending(db, telegramId, action) {
  await db.prepare(
    "UPDATE bot_users SET pending_action = ?, updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?"
  ).bind(action, telegramId).run();
}

// ------------------------------- شهرها --------------------------------
async function getSavedCities(db, telegramId) {
  const result = await db.prepare(
    "SELECT city FROM user_cities WHERE telegram_id = ? ORDER BY city"
  ).bind(telegramId).all();
  return (result.results || []).map(row => row.city);
}

async function toggleCity(db, telegramId, city) {
  const existing = await db.prepare(
    "SELECT 1 AS found FROM user_cities WHERE telegram_id = ? AND city = ?"
  ).bind(telegramId, city).first();

  if (existing) {
    await db.prepare("DELETE FROM user_cities WHERE telegram_id = ? AND city = ?")
      .bind(telegramId, city).run();
    return { action: "removed" };
  }

  const count = await db.prepare(
    "SELECT COUNT(*) AS total FROM user_cities WHERE telegram_id = ?"
  ).bind(telegramId).first();

  if (Number(count?.total || 0) >= MAX_CITIES_PER_USER) return { action: "limit" };

  await db.prepare("INSERT OR IGNORE INTO user_cities (telegram_id, city) VALUES (?, ?)")
    .bind(telegramId, city).run();
  return { action: "added" };
}

// -------------------------------- کدها ---------------------------------
async function getCodes(db, telegramId) {
  const result = await db.prepare(
    "SELECT code FROM user_codes WHERE telegram_id = ? ORDER BY code"
  ).bind(telegramId).all();
  return (result.results || []).map(row => row.code);
}

async function addCodes(db, telegramId, rawText) {
  const wanted = parseCodeList(rawText);
  if (!wanted.length) return { added: [], duplicate: [], invalid: true, limited: [] };

  const existing = new Set(await getCodes(db, telegramId));
  const added = [];
  const duplicate = [];
  const limited = [];

  for (const code of wanted) {
    if (existing.has(code)) { duplicate.push(code); continue; }
    if (existing.size >= MAX_CODES_PER_USER) { limited.push(code); continue; }
    await db.prepare("INSERT OR IGNORE INTO user_codes (telegram_id, code) VALUES (?, ?)")
      .bind(telegramId, code).run();
    existing.add(code);
    added.push(code);
  }

  return { added, duplicate, limited, invalid: false };
}

async function removeCode(db, telegramId, code) {
  await db.prepare("DELETE FROM user_codes WHERE telegram_id = ? AND code = ?")
    .bind(telegramId, code).run();
}

// متن کاربر مثل «۰۳۷ ۰۵۰» یا «037,050» را به لیست کد تبدیل می‌کند
function parseCodeList(rawText) {
  const text = normalizeDigits(String(rawText || ""));
  const parts = text.split(/[^0-9]+/).filter(Boolean);
  const codes = [];
  for (const part of parts) {
    const code = formatCode(part);
    if (code && !codes.includes(code)) codes.push(code);
  }
  return codes.slice(0, MAX_CODES_PER_USER);
}

// نمایش یکدست کد: 38 ← 038
function formatCode(value) {
  const digits = normalizeDigits(String(value || "")).replace(/[^0-9]/g, "");
  if (!digits || digits.length > 4) return "";
  const trimmed = digits.replace(/^0+/, "") || "0";
  return trimmed.padStart(3, "0");
}

// مقایسه کدها بدون حساسیت به صفر ابتدایی و ارقام فارسی
function codeKey(value) {
  const digits = normalizeDigits(String(value || "")).replace(/[^0-9]/g, "");
  if (!digits) return "";
  return digits.replace(/^0+/, "") || "0";
}

function sameCode(first, second) {
  const a = codeKey(first);
  const b = codeKey(second);
  return !!a && a === b;
}

// ---------------------------------------------------------------------------
// پردازش پیام‌های تلگرام
// ---------------------------------------------------------------------------
async function handleUpdate(update, env) {
  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, env);
      return;
    }

    const message = update.message;
    if (!message?.chat?.id || !message.text) return;

    const db = env.bargheto;
    await upsertUser(db, message.from);

    const userId = message.from.id;
    const chatId = message.chat.id;
    if (rateLimited(userId)) return;
    const text = normalize(message.text.replace(/@\w+$/, "")).trim();
    const user = await getUserRow(db, userId);
    const pending = user?.pending_action || null;

    // ---------------------- منو و دستورها ----------------------
    if (text === "/start" || text.startsWith("/start ")) {
      await setPending(db, userId, null);
      await sendMessage(chatId, welcomeText(message.from?.first_name), MAIN_KEYBOARD);
      return;
    }

    if (text === "/help" || text === "ℹ️ راهنما") {
      await setPending(db, userId, null);
      await sendMessage(chatId, helpText(), MAIN_KEYBOARD);
      return;
    }

    if (text === "🏙 شهرهای من" || text === "/cities" || text === "/setcity") {
      await setPending(db, userId, null);
      const cities = await getSavedCities(db, userId);
      await sendMessage(chatId, cityPanelText(cities), await cityKeyboard(db, userId));
      return;
    }

    if (text === "🔔 اعلان خودکار" || text === "/alerts" || text === "/codes") {
      await setPending(db, userId, null);
      await sendAlertPanel(chatId, db, userId);
      return;
    }

    if (text === "🔎 ج��تجو" || text === "/search") {
      await setPending(db, userId, "search");
      await sendMessage(chatId,
        "🔎 <b>جستجو</b>\n\n" +
        "یکی از این دو را بفرستید:\n" +
        "• نام محله یا خیابان → <code>حر</code>\n" +
        "• کد کارت روی سایت → <code>038</code>",
        { force_reply: true, selective: true, input_field_placeholder: "نام منطقه یا کد…" }
      );
      return;
    }

    if (text.startsWith("/addcode")) {
      await setPending(db, userId, null);
      await sendCodeConfirmation(chatId, await getOutagesCached(), text.slice("/addcode".length));
      return;
    }

    const outages = await getOutagesCached();

    if (text === "/test") {
      if (!outages.length) {
        await sendMessage(chatId, "⚠️ سایت دریافت شد، اما رکوردی استخراج نشد.", MAIN_KEYBOARD);
      } else {
        await sendResults(chatId, outages.slice(0, 5), `تست موفق — ${outages.length} رکورد`);
      }
      return;
    }

    if (text === "/debug") {
      const cities = await getSavedCities(db, userId);
      const codes = await getCodes(db, userId);
      const withCode = outages.filter(item => item.code);
      await sendMessage(chatId,
        `🛠 <b>وضعیت استخراج</b>\n` +
        `کل رکوردها: <b>${outages.length}</b>\n` +
        `دارای کد: <b>${withCode.length}</b>\n` +
        `نمونه کدها: <code>${escapeHtml([...new Set(withCode.map(i => i.code))].slice(0, 15).join("، ") || "ندارد")}</code>\n` +
        `صفحات خوانده‌شده از سایت: <b>${toPersianDigits(lastSourceDebug.pagesFetched || 1)}</b>\n` +
        `وضعیت سایت: <b>HTTP ${lastSourceDebug.status || "?"}</b>\n` +
        `پراکسی متن‌خوان: <b>${lastSourceDebug.readerUsed ? `ف��ال (HTTP ${lastSourceDebug.readerStatus || "?"})` : "خاموش"}</b>\n` +
        `شهرهای من: <b>${escapeHtml(cities.join("، ") || "ندارد")}</b>\n` +
        `کدهای من: <b>${escapeHtml(codes.map(toPersianDigits).join("، ") || "ندارد")}</b>`,
        MAIN_KEYBOARD
      );
      return;
    }

    if (text === "📍 مکان من" || text === "/myplace") {
      await setPending(db, userId, null);
      await sendMyPlace(chatId, db, userId, outages);
      return;
    }

    if (text === "📋 مشاهده لیست خاموشی" || text === "/list") {
      await setPending(db, userId, null);
      await sendMessage(chatId,
        "🏙 <b>مشاهده لیست خاموشی</b>\n\nشهر موردنظر را انتخاب کنید تا همه خاموشی‌های ثبت‌شده آن را ببینید:",
        await listCityKeyboard(db, userId)
      );
      return;
    }

    if (text.startsWith("/code")) {
      await setPending(db, userId, null);
      await runSearch(chatId, db, userId, outages, text.slice("/code".length).trim());
      return;
    }

    if (text.startsWith("/")) {
      await sendMessage(chatId, "دستور ناشناخته است. از دکمه‌های منو استفاده کنید.", MAIN_KEYBOARD);
      return;
    }

    // ------------------- متن آزاد: ثبت کد یا جست‌وجو -------------------
    if (pending === "add_codes") {
      await setPending(db, userId, null);
      await sendCodeConfirmation(chatId, outages, text);
      return;
    }

    await setPending(db, userId, null);
    await runSearch(chatId, db, userId, outages, text);
  } catch (error) {
    console.error("handleUpdate error:", error);
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    if (chatId) {
      await sendMessage(chatId, "❌ خطایی در دریافت یا پردازش اطلاعات رخ داد.", MAIN_KEYBOARD);
    }
  }
}

// ------------------------------- جست‌وجو -------------------------------
async function runSearch(chatId, db, userId, outages, query) {
  const cleaned = cleanField(query);
  if (!cleaned) {
    await sendMessage(chatId, "متن جست‌وجو خالی است.", MAIN_KEYBOARD);
    return;
  }

  const asCode = isCodeQuery(cleaned);
  const cities = await getSavedCities(db, userId);

  let results = asCode
    ? outages.filter(item => sameCode(item.code, cleaned))
    : filterOutages(outages, cleaned);

  // اگر چند شهر ذخیره شده باشد، نتیجه همه آن شهرها با هم نشان داده می‌شود.
  if (cities.length) {
    const local = results.filter(item => matchesAnyCity(item, cities));
    if (local.length) results = local;
  }

  await db.prepare("UPDATE bot_users SET last_query = ?, updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?")
    .bind(cleaned.slice(0, 60), userId).run();

  if (!results.length) {
    await sendMessage(chatId,
      `🔍 برای «${escapeHtml(cleaned)}» موردی پیدا نشد.\n` +
      (asCode
        ? "این کد امروز روی سایت برنامه‌ای ندارد یا عدد کد درست نیست."
        : "نام کوتاه‌تری امتحان کنید؛ مثلاً «حر» به‌جای «خیابان حر ۱۴»."),
      MAIN_KEYBOARD
    );
    return;
  }

  const codes = [...new Set(results.map(item => item.code).filter(Boolean))];
  const title = asCode
    ? `کد ${toPersianDigits(formatCode(cleaned))} — ${summarizeCities(results)}`
    : `نتیجه جست‌وجوی «${escapeHtml(cleaned)}» — ${summarizeCities(results)}`;

  const buttons = codes.slice(0, 6).map(code => ({
    text: `🔔 ثبت کد ${toPersianDigits(code)} برای اعلان شبانه`,
    callback_data: `add_code:${code}`
  }));

  await sendResults(chatId, sortCards(results).slice(0, 20), title,
    buttons.length ? { inline_keyboard: chunk(buttons, 1) } : undefined);
}

function summarizeCities(results) {
  const counts = new Map();
  for (const item of results) counts.set(item.city, (counts.get(item.city) || 0) + 1);
  return [...counts.entries()]
    .map(([city, count]) => `${city} (${toPersianDigits(count)})`)
    .join("، ");
}

// ---------------------------- پنل اعلان خودکار ----------------------------
async function sendAlertPanel(chatId, db, userId) {
  const codes = await getCodes(db, userId);
  const user = await getUserRow(db, userId);
  const enabled = Number(user?.alerts_enabled ?? 1) === 1;

  const body = `🔔 <b>اعلان خودکار شبانه</b>\n\n` +
    `هر شب ساعت <b>۰۱:۳۰</b> برنامه فردای کدهای زیر را برایتان می‌فرستم؛ اگر آن ساعت روی سایت نبود، <b>۰۷:۰۰ صبح</b> دوباره چک می‌کنم.\n\n` +
    `وضعیت: ${enabled ? "🔔 روشن" : "🔕 خاموش"}\n` +
    `کدهای ثبت‌شده: ${codes.length
      ? "<b>" + escapeHtml(codes.map(toPersianDigits).join("، ")) + "</b>"
      : "هنوز کدی ثبت نکرده‌اید"}\n\n` +
    `برای افزودن، دکمه «➕ ثبت کد» را بزنید و کدها را با فاصله بفرستید؛ مثلاً:\n<code>037 050</code>\n` +
    `بعد از ارسال کد، آدرس آن را نشانتان می‌دهم تا تایید نهایی کنید.`;

  const codeButtons = codes.map(code => ({
    text: `🗑 ${toPersianDigits(code)}`,
    callback_data: `del_code:${code}`
  }));

  await sendMessage(chatId, body, {
    inline_keyboard: [
      [{ text: "➕ ثبت کد", callback_data: "add_codes" }],
      ...chunk(codeButtons, 3),
      [
        { text: enabled ? "🔕 خاموش کردن" : "🔔 روشن کردن", callback_data: "toggle_alerts" },
        { text: "📨 دریافت فوری", callback_data: "run_alert_now" }
      ]
    ]
  });
}

function codeAddMessage(result) {
  if (result.invalid) {
    return "⚠️ کد معتبری پیدا نکردم.\nکدها فقط عدد هستند؛ مثلاً: <code>037 050</code>";
  }
  const lines = [];
  if (result.added.length) {
    lines.push(`✅ ثبت شد: <b>${escapeHtml(result.added.map(toPersianDigits).join("، "))}</b>`);
  }
  if (result.duplicate.length) {
    lines.push(`ℹ️ از قبل ثبت بود: ${escapeHtml(result.duplicate.map(toPersianDigits).join("، "))}`);
  }
  if (result.limited.length) {
    lines.push(`   ️ سقف ${toPersianDigits(MAX_CODES_PER_USER)} کد پر شده است؛ ثبت نشد: ${escapeHtml(result.limited.map(toPersianDigits).join("، "))}`);
  }
  lines.push("\nهر شب ساعت <b>۰۱:۳۰</b> برنامه فردای همین کدها ارسال می‌شود و اگر آماده نبود، <b>۰۷:۰۰ صبح</b> دوباره چک می‌شود.");
  return lines.join("\n");
}

// ------------------------------ پنل شهرها ------------------------------
function cityPanelText(cities) {
  return `🏙 <b>شهرهای من</b>\n\n` +
    (cities.length
      ? `شهرهای فعلی: <b>${escapeHtml(cities.join("، "))}</b>\n\n`
      : "هنوز شهری انتخاب نکرده‌اید.\n\n") +
    `تا ${toPersianDigits(MAX_CITIES_PER_USER)} شهر می‌توانید انتخاب کنید (مثلاً بابل و بابلسر با هم).\n` +
    `با زدن روی هر شهر، اضافه یا حذ   می‌شود.`;
}

async function cityKeyboard(db, userId) {
  const selected = new Set(await getSavedCities(db, userId));
  return {
    inline_keyboard: [
      ...chunk(CITIES.map(city => ({
        text: `${selected.has(city) ? "✅ " : ""}${city}`,
        callback_data: `toggle_city:${city}`
      })), 3),
      [{ text: "🗑 حذف همه شهرها", callback_data: "clear_cities" }]
    ]
  };
}

// مکان من: برنامه خاموشی کدهای موردعلاقه ثبت‌شده کاربر
async function sendMyPlace(chatId, db, userId, outages) {
  const codes = await getCodes(db, userId);

  if (!codes.length) {
    await setPending(db, userId, "add_codes");
    await sendMessage(chatId,
      "📍 <b>مکان من</b>\n\nهنوز کدی ثبت نکرده‌اید.\n" +
      "کد یا کدهای خود را در یک پیام با فاصله بفرستید؛ مثلاً:\n<code>037 050</code>",
      { force_reply: true, selective: true, input_field_placeholder: "مثلاً 037 050" }
    );
    return;
  }

  const results = outages.filter(item => codes.some(code => sameCode(item.code, code)));

  if (!results.length) {
    await sendMessage(chatId,
      `📍 <b>مکان من</b>\nکدهای شما: <b>${escapeHtml(codes.map(toPersianDigits).join("، "))}</b>\n\n` +
      "فعلاً برای این کدها خاموشی ثبت‌شده‌ای روی سایت نیست. هر شب ساعت <b>۰۱:۳۰</b> و صبح <b>۰۷:۰۰</b> خودکار بررسی می‌کنم.",
      MAIN_KEYBOARD
    );
    return;
  }

  await sendResults(chatId, sortCards(results).slice(0, 30),
    `📍 مکان من — کدهای ${codes.map(toPersianDigits).join("، ")} (${toPersianDigits(countGroups(results))} منطقه، ${toPersianDigits(results.length)} نوبت)`,
    { inline_keyboard: [[{ text: "🔔 مدیریت کدها و اعلان خودکار", callback_data: "open_alerts" }]] }
  );
}

// کیبورد انتخاب شهر برای مشاهده لیست خاموشی (شهرهای ذخیره‌شده بالاتر نمایش داده می‌شوند)
async function listCityKeyboard(db, userId) {
  const saved = await getSavedCities(db, userId);
  const savedSet = new Set(saved.map(cityKey));
  const ordered = [
    ...CITIES.filter(city => savedSet.has(cityKey(city))),
    ...CITIES.filter(city => !savedSet.has(cityKey(city)))
  ];

  return {
    inline_keyboard: chunk(ordered.map(city => ({
      text: `${savedSet.has(cityKey(city)) ? "⭐ " : ""}${city}`,
      callback_data: `list_city:${city}`
    })), 2)
  };
}

// پیش‌نمایش آدرس هر کد و گرفتن تایید نهایی پیش از ثبت
async function sendCodeConfirmation(chatId, outages, rawInput) {
  const codes = parseCodeList(rawInput).slice(0, MAX_CODES_PER_USER);

  if (!codes.length) {
    await sendMessage(chatId,
      "⚠️ کد معتبری پیدا نکردم.\nکدها فقط عدد هستند؛ مثلاً: <code>037 050</code>",
      MAIN_KEYBOARD);
    return;
  }

  const blocks = codes.map(code => {
    const matches = outages.filter(item => sameCode(item.code, code));
    if (!matches.length) {
      return `🔢 <b>کد ${toPersianDigits(code)}</b>\n⚠️ امروز روی سایت برنامه‌ای ندارد؛ ولی می‌توانید ثبتش کنید.`;
    }
    const cities = [...new Set(matches.map(item => item.city))].join("، ");
    const extra = matches.length > 1
      ? `\n➕ ${toPersianDigits(matches.length - 1)} کارت دیگر با همین کد`
      : "";
    return `🔢 <b>کد ${toPersianDigits(code)}</b> — 📍 ${escapeHtml(cities)}\n` +
      `🏠 ${escapeHtml(matches[0].address)}\n` +
      `🕐 ${matches[0].startTime} تا ${matches[0].endTime}${extra}`;
  });

  await sendMessage(chatId,
    `❓ <b>تایید نهایی ثبت کد</b>\n\n${blocks.join("\n\n")}\n\n` +
    `اگر آدرس درست است، تایید کنید تا هر شب ساعت <b>۰۱:۳۰</b> (و در صورت نیاز <b>۰۷:۰۰ صبح</b>) برنامه همین کدها را برایتان بفرستم.`,
    {
      inline_keyboard: [[
        { text: "✅ تایید و ثبت", callback_data: `confirm_codes:${codes.join(",")}` },
        { text: "❌ انصراف", callback_data: "cancel_codes" }
      ]]
    }
  );
}

// پیام خوشامد بعد از /start — کوتاه، با دعوت به خواندن راهنما
function welcomeText(firstName) {
  const hello = firstName ? `سلام <b>${escapeHtml(firstName)}</b> 👋` : "سلام 👋";
  return `${hello}\n\n` +
    "به ربات <b>برق تو 💡</b> خوش اومدی!\n" +
    "اینجا برنامه قطعی برق شهرهای مازندران رو لحظه‌ای از سایت مرجع می‌گیرم و مرتب بهت نشون میدم. می‌تونی منطقه‌ت رو ذخیره کنی تا هر شب خودکار خبرت کنم.\n\n" +
    "👇 قبل از هر کاری، یه بار دکمهٔ <b>ℹ️ راهنما</b> رو بزن و کامل بخونش؛ دو دقیقه وقت می‌بره ولی دیگه هیچی برات گنگ نمی‌مونه. 😉\n\n" +
    "یا همین حالا دستور /help رو بفرست.";
}

function helpText() {
  return "ℹ️ <b>راهنمای کامل ربات برق تو 💡</b>\n" +
    "خیلی ساده توضیح میدم، از اول تا آخر بخون 👇\n\n" +
    "────────────────────\n" +
    "🔢 <b>اول بدون کد منطقه چیه؟</b>\n" +
    "توی سایت مرجع، هر کارت خاموشی اول آدرسش یه عدد داره، مثلاً:\n" +
    "<code>038- میدان مادر، حر 14، ...</code>\n" +
    "اون <b>۰۳۸</b> میشه کد منطقهٔ تو. هر جا این ربات گفت «کد»، منظورش همینه. صفر اولش مهم نیست، <code>38</code> و <code>038</code> و <code>۰۳۸</code> فرقی ندارن.\n\n" +
    "────────────────────\n" +
    "📍 <b>دکمهٔ مکان من</b>\n" +
    "مهم‌ترین دکمه! می‌زنی روش و همون لحظه برنامهٔ خاموشی <b>کدهایی که ثبت کردی</b> رو می‌گیری — امروز و فردا با ساعت دقیق.\n" +
    "اگه هنوز کدی ثبت نکرده باشی، خودش ازت می‌پرسه و ثبت می‌کنه. (دستور: /myplace)\n\n" +
    "📋 <b>دکمهٔ مشاهده لیست خاموشی</b>\n" +
    "اول لیست شهرها رو نشونت میدم (شهرهای ذخیره‌شده‌ت با ⭐ بالاترن)، شهر رو که زدی، <b>همهٔ خاموشی‌های اون شهر</b> رو میارم؛ از تموم صفحه‌های سایت، نه فقط صفحهٔ اول. (دستور: /list)\n\n" +
    "🔎 <b>دکمهٔ جستجو</b>\n" +
    "دو جور می‌تونی جستجو کنی:\n" +
    "• با <b>اسم محله</b>: مثلاً بفرست <code>حر</code> یا <code>کمربندی</code>\n" +
    "• با <b>کد</b>: مثلاً بفرست <code>038</code>\n" +
    "نتیجه رو توی همهٔ شهرهایی که ذخیره کردی می‌گردم، پس مثلاً «حر» رو هم‌زمان توی <b>بابل و بابلسر</b> بهت نشون میدم. (دستور: /search)\n\n" +
    "🏙 <b>دکمهٔ شهرهای من</b>\n" +
    "تا <b>۵ شهر</b> رو می‌تونی هم‌زمان انتخاب کنی. روی اسم شهر بزنی اضافه میشه، دوباره بزنی حذف میشه. (دستور: /mycities)\n\n" +
    "🔔 <b>دکمهٔ اعلان خودکار</b>\n" +
    "این جاییه که کدهات رو ثبت/حذف می‌کنی:\n" +
    "۱ٔ دکمه رو بزن ← ۲ٔ کد یا کدهات رو بفرست، مثلاً <code>037 050</code>\n" +
    "۳ٔ من <b>آدرس ��ر کد</b> رو نشونت میدم ← ۴ٔ اگه درست بود دکمهٔ تایید رو بزن.\n" +
    "بعدش <b>هر شب ساعت ۰۱:۳۰</b> خودم میرم سایت رو چک می‌کنم؛ اگه کارت فردا اومده باشه برنامه‌ش رو برات می‌فرستم. اگه هنوز نیومده بود، بهت میگم «برنامه یافت نشد» و <b>۰۷:۰۰ صبح</b> دوباره چک می‌کنم و خبرت می‌کنم. تکراری هم نمی‌فرستم. تا <b>۱۰ کد</b> جا داری. (دستورات: /alerts و /addcode)\n\n" +
    "───────────────────���\n" +
    "📄 <b>کارت خاموشی رو چطور بخونم؟</b>\n" +
    "🟡 آماده باش = هنوز شروع نشده\n" +
    "🔴 در حال خاموشی = الان برق قطعه\n" +
    "✅ پایان یافته = تموم شده\n" +
    "⏳ زمان تا شروع قطعی = چقدر دیگه مونده (لحظه‌ای حساب میشه)\n" +
    "ساعت شروع و پایان تقریبی، شهر و تاریخ هم پایین هر کارت هست.\n\n" +
    "────────────────────\n" +
    "💡 <b>پیشنها�� من برای شروع (۳ قدم)</b>\n" +
    "۱ٔ از 🏙 شهرهای من، شهرت رو انت  اب کن.\n" +
    "۲ٔ از 🔎 جستجو، اسم محله‌ت رو بزن و کد خودت رو پیدا کن.\n" +
    "۳ٔ همون کد رو توی 🔔 اعلان خودکار ثبت کن. تموم! بعدش فقط 📍 مکان من رو می‌زنی.\n\n" +
    "────────────────────\n" +
    "❓ <b>چند سوال رایج</b>\n" +
    "• <b>چرا چیزی پیدا نشد؟</b> شاید هنوز برنامهٔ جدید ر    ی سایت نرفته؛ معمولاً شب‌ها آپدیت میشه.\n" +
    "• <b>اسم محله رو نمی‌گیره؟</b> کوتاه‌تر بنویس؛ مثلاً فقط <code>حر</code> به‌جای «خیابان حر ۱۴».\n" +
    "• <b>اطلاعات از کجاست؟</b> مستقیم از سایت مرجع؛ من فقط مرتبش می‌کنم، پس امکان تغییر لحظه‌ای برنامه از طرف برق هست.\n" +
    "• <b>اعلان نمی‌خوام!</b> توی 🔔 اعلان خودکا  ، با یه دکمه خاموشش کن.\n\n" +
    "👨‍💻 برنامه‌نویسی توسط <b>Cloner</b>\n" +
    "🔗 <a href=\"https://github.com/Shayan-alinezhad\">GitHub: Shayan-alinezhad</a>";
}

// ---------------------------- دکمه‌های شیشه‌ای ----------------------------
async function handleCallbackQuery(callback, env) {
  const chatId = callback.message?.chat?.id;
  const user = callback.from;
  if (!chatId || !user) return;

  const db = env.bargheto;
  await upsertUser(db, user);
  const data = callback.data || "";

  if (data.startsWith("toggle_city:")) {
    const city = data.slice("toggle_city:".length);
    if (!CITIES.includes(city)) {
      await answerCallbackQuery(callback.id, "شهر نامعتبر است.");
      return;
    }
    const result = await toggleCity(db, user.id, city);
    if (result.action === "limit") {
      await answerCallbackQuery(callback.id, `حداکثر ${MAX_CITIES_PER_USER} شهر مجاز است.`);
      return;
    }
    await answerCallbackQuery(callback.id, result.action === "added" ? `${city} اضافه شد ✅` : `${city} حذف شد 🗑`);
    const cities = await getSavedCities(db, user.id);
    await editMessage(chatId, callback.message.message_id, cityPanelText(cities), await cityKeyboard(db, user.id));
    return;
  }

  if (data === "clear_cities") {
    await db.prepare("DELETE FROM user_cities WHERE telegram_id = ?").bind(user.id).run();
    await db.prepare("UPDATE bot_users SET city = NULL WHERE telegram_id = ?").bind(user.id).run();
    await answerCallbackQuery(callback.id, "همه شهرها حذف شدند.");
    await editMessage(chatId, callback.message.message_id, cityPanelText([]), await cityKeyboard(db, user.id));
    return;
  }

  if (data === "add_codes") {
    await setPending(db, user.id, "add_codes");
    await answerCallbackQuery(callback.id, "کدها را بفرستید");
    await sendMessage(chatId,
      "🔢 کد یا کدهای موردنظرتان را در یک پیام با فاصله بفرستید؛ مثلاً:\n" +
      "<code>037 050</code>\n\nکد هر کارت، عددی است که ابتدای متن کارت سایت نوشته شده است (مثل <code>038-</code>).",
      { force_reply: true, selective: true, input_field_placeholder: "مثلاً 037 050" }
    );
    return;
  }

  if (data.startsWith("add_code:")) {
    await answerCallbackQuery(callback.id, "در حال بررسی آدرس کد…");
    await sendCodeConfirmation(chatId, await getOutagesCached(), data.slice("add_code:".length));
    return;
  }

  if (data.startsWith("confirm_codes:")) {
    const result = await addCodes(db, user.id, data.slice("confirm_codes:".length).replace(/,/g, " "));
    await answerCallbackQuery(callback.id, result.added.length ? "ثبت شد 🔔" : "از قبل ثبت بود");
    await editMessage(chatId, callback.message.message_id, codeAddMessage(result));
    await sendAlertPanel(chatId, db, user.id);
    return;
  }

  if (data === "open_alerts") {
    await answerCallbackQuery(callback.id, "");
    await sendAlertPanel(chatId, db, user.id);
    return;
  }

  if (data === "cancel_codes") {
    await answerCallbackQuery(callback.id, "لغو شد");
    await editMessage(chatId, callback.message.message_id, "❌ ثبت کد لغو شد.");
    return;
  }

  if (data.startsWith("list_city:")) {
    const city = data.slice("list_city:".length);
    await answerCallbackQuery(callback.id, `${city} — در حال دریافت…`);
    const outages = await getOutagesCached();
    const results = outages.filter(item => sameCity(item.city, city));
    if (!results.length) {
      await sendMessage(chatId, `برای <b>${escapeHtml(city)}</b> فعلاً خاموشی ثبت‌شده‌ای روی سایت نیست.`, MAIN_KEYBOARD);
      return;
    }
    await sendResults(chatId, sortCards(results).slice(0, 30),
      `📋 خاموشی‌های ${city} — ${toPersianDigits(results.length)} مورد`);
    return;
  }

  if (data.startsWith("del_code:")) {
    await removeCode(db, user.id, data.slice("del_code:".length));
    await answerCallbackQuery(callback.id, "حذف شد 🗑");
    await sendAlertPanel(chatId, db, user.id);
    return;
  }

  if (data === "toggle_alerts") {
    const row = await getUserRow(db, user.id);
    const next = Number(row?.alerts_enabled ?? 1) === 1 ? 0 : 1;
    await db.prepare("UPDATE bot_users SET alerts_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?")
      .bind(next, user.id).run();
    await answerCallbackQuery(callback.id, next ? "اعلان روشن شد 🔔" : "اعلان خاموش شد 🔕");
    await sendAlertPanel(chatId, db, user.id);
    return;
  }

  if (data === "run_alert_now") {
    await answerCallbackQuery(callback.id, "در حال بررسی سایت…");
    const outages = await getOutagesCached();
    const report = await notifyUser(env, user.id, outages, { force: true });
    if (!report.sent) {
      await sendMessage(chatId,
        report.reason === "no_codes"
          ? "ابتدا حداقل یک کد ثبت کنید."
          : "فعلاً برنامه‌ای برای کدهای شما روی سایت نیست.",
        MAIN_KEYBOARD);
    }
    return;
  }

  await answerCallbackQuery(callback.id, "");
}

// ---------------------------------------------------------------------------
// اعلان خودکار شبانه (هر شب ۰۱:۳۰ به وقت تهران)
// ---------------------------------------------------------------------------
async function runNightlyAlerts(env, options = {}) {
  const db = env.bargheto;
  await ensureDatabase(db);
  const slot = options.slot === "morning" ? "morning" : "night";

  const outages = await getOutages();
  if (!outages.length) return { users: 0, sent: 0, slot, note: "no_outages" };

  const users = await db.prepare(`
    SELECT DISTINCT u.telegram_id
    FROM bot_users u
    JOIN user_codes c ON c.telegram_id = u.telegram_id
    WHERE u.alerts_enabled = 1 AND u.blocked = 0
  `).all();

  let sent = 0;
  const details = [];
  for (const row of users.results || []) {
    const report = await notifyUser(env, row.telegram_id, outages, { force: !!options.force, slot });
    if (report.sent) sent += 1;
    details.push({
      telegram_id: row.telegram_id,
      sent: !!report.sent,
      reason: report.reason || "ok",
      count: report.count || 0,
      codes: report.codes || []
    });
    await sleep(120);
  }

  await safeRun(db, "DELETE FROM sent_alerts WHERE sent_at < datetime('now', '-10 days')");
  return { users: (users.results || []).length, sent, slot, totalItems: outages.length, details };
}

// برای یک کاربر: فقط کا��ت‌های مربوط به کدهای ثبت‌شده او را می‌فرستد
async function notifyUser(env, telegramId, outages, options = {}) {
  const db = env.bargheto;
  const codes = await getCodes(db, telegramId);
  if (!codes.length) return { sent: false, reason: "no_codes", codes: [] };

  let matches = outages.filter(item =>
    codes.some(code => sameCode(item.code, code))
  );

  // اگر کاربر شهر ذخیره کرده، تا جایی که نتیجه می‌ماند محدود به همان شهرها می‌شود
  const cities = await getSavedCities(db, telegramId);
  if (cities.length) {
    const local = matches.filter(item => matchesAnyCity(item, cities));
    if (local.length) matches = local;
  }

  // چک شبانه دنبال <b>کارت فردا</b> است؛ چک صبح اگر فردا نبود، برنامهٔ امروز را می‌فرستد
  const slot = options.slot === "morning" ? "morning" : "night";
  const tomorrow = matches.filter(item => String(item.day || "").includes("فردا"));
  let scope = "tomorrow";

  if (tomorrow.length) {
    matches = tomorrow;
  } else if (slot === "morning" || options.force) {
    scope = "today";
  } else {
    matches = [];
  }

  // اگر برنامهٔ جدیدی نیست، همان را خبر می‌دهیم (هر نوبت فقط یک بار)
  if (!matches.length) {
    const emptyKey = `none|${slot}|${persianDateInTehran()}`;
    if (!options.force) {
      const seenEmpty = await db.prepare(
        "SELECT 1 AS found FROM sent_alerts WHERE telegram_id = ? AND fingerprint = ?"
      ).bind(telegramId, emptyKey).first();
      if (seenEmpty) return { sent: false, reason: "already_sent_empty", codes };
    }

    const nextCheck = slot === "night"
      ? "��� دوباره <b>ساعت ۷ صبح</b> سایت را چک می‌کنم و به‌محض اینکه برنامه آپلود شد خبرتان می‌کنم."
      : "🕓 امشب <b>ساعت ۱:۳۰ بامداد</b> دوباره چک می‌کنم و خبرتان می‌کنم.";

    const ok = await sendMessage(telegramId,
      `🔔 <b>اعلان خودکار</b>\n\n` +
      `برنامهٔ جدیدی برای کدهای <b>${codes.map(toPersianDigits).join("، ")}</b> پیدا نشد — هنوز کارت فردا روی سایت قرار نگرفته.\n\n` +
      `${nextCheck}\n\n` +
      `هر وقت خواستید دستی هم چک کنید، دکمهٔ 📍 مکان من را بزنید.`,
      MAIN_KEYBOARD);

    if (ok === false) {
      await safeRun(db, `UPDATE bot_users SET blocked = 1 WHERE telegram_id = ${Number(telegramId)}`);
      return { sent: false, reason: "blocked", codes };
    }

    await db.prepare(
      "INSERT OR IGNORE INTO sent_alerts (telegram_id, fingerprint) VALUES (?, ?)"
    ).bind(telegramId, emptyKey).run();

    return { sent: true, reason: "not_published_notice", count: 0, codes, scope };
  }

  matches = sortCards(matches);

  // هر شب یک پیام کامل می‌رود؛ اگر برنامه عوض نشده باشد، دوباره نمی‌فرستیم
  const digest = dailyDigest(matches);
  if (!options.force) {
    const seen = await db.prepare(
      "SELECT 1 AS found FROM sent_alerts WHERE telegram_id = ? AND fingerprint = ?"
    ).bind(telegramId, digest).first();
    if (seen) return { sent: false, reason: "already_sent", codes, count: matches.length };
  }

  const scopeLabel = scope === "tomorrow" ? "برنامهٔ فردا" : "برنامهٔ امروز";
  const title = `🔔 اعلان خودکار — ${scopeLabel} کدهای ${codes.map(toPersianDigits).join("، ")}`;
  const ok = await sendResults(telegramId, matches.slice(0, 15), title);

  if (ok === false) {
    await safeRun(db, `UPDATE bot_users SET blocked = 1 WHERE telegram_id = ${Number(telegramId)}`);
    return { sent: false, reason: "blocked", codes };
  }

  await db.prepare(
    "INSERT OR IGNORE INTO sent_alerts (telegram_id, fingerprint) VALUES (?, ?)"
  ).bind(telegramId, digest).run();

  return { sent: true, count: matches.length, codes, scope };
}

// امضای کل برنامهٔ یک کاربر در یک شب (تا پیام تکراری نرود)
function dailyDigest(items) {
  const body = items
    .map(item => `${item.date}|${item.startTime}|${item.endTime}|${item.code}`)
    .sort()
    .join(";");
  let hash = 0;
  for (let index = 0; index < body.length; index++) {
    hash = (hash * 31 + body.charCodeAt(index)) | 0;
  }
  return `daily|${items.length}|${hash}`;
}

function fingerprintOf(item) {
  return [item.city, item.date, item.startTime, item.endTime, item.code, item.address]
    .join("|")
    .slice(0, 220);
}

// ---------------------------------------------------------------------------
// دریافت و استخراج اطلاعات سایت
// ---------------------------------------------------------------------------
// سایت مرجع صفحه‌بندی دارد (۱، ۲، ۳، …)؛ همه صفحات خوانده و یکجا برگردانده می‌شوند
async function getOutages() {
  const source = await fetchSourceHtml(SOURCE_URL);
  const { response, html, finalUrl, redirectCount } = source;
  if (!response.ok) throw new Error(`Source HTTP ${response.status}`);

  const pageText = htmlToText(html);
  const collected = parseOutages(pageText);
  const seen = new Set(collected.map(item => `${item.city}|${item.date}|${item.startTime}|${item.address}`));

  const pageUrls = discoverPageUrls(html, finalUrl);
  let pagesFetched = 1;

  for (const url of pageUrls) {
    let added = 0;
    try {
      const next = await fetchSourceHtml(url);
      if (!next.response.ok) break;
      pagesFetched += 1;
      for (const item of parseOutages(htmlToText(next.html))) {
        const key = `${item.city}|${item.date}|${item.startTime}|${item.address}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(item);
        added += 1;
      }
    } catch (error) {
      console.error("page fetch failed:", url, error);
      break;
    }
    if (!added) break; // صفحه خالی یا تکراری یعنی به انتهای لیست رسیدیم
    await sleep(150);
  }

  // Fallback: اگر دریافت مستقیم هیچ رکوردی نداد (مثلاً سایت جلوی درخواست
  // مستقیم Worker را با چالش ضدربات/کلودفلر می‌گیرد و صفحهٔ خالی برمی‌گرداند)،
  // همان آدرس را از طریق پراکسی متن‌خوان می‌خوانیم و دوباره پارس می‌کنیم.
  let readerUsed = false;
  let readerStatus = 0;
  if (!collected.length) {
    try {
      const reader = await fetchViaReader(finalUrl || SOURCE_URL);
      readerUsed = true;
      readerStatus = reader.status;
      if (reader.ok && reader.text) {
        for (const item of parseOutages(reader.text)) {
          const key = `${item.city}|${item.date}|${item.startTime}|${item.address}`;
          if (seen.has(key)) continue;
          seen.add(key);
          collected.push(item);
        }
      }
    } catch (error) {
      console.error("reader fallback failed:", error);
    }
  }

  lastSourceDebug = {
    status: response.status,
    finalUrl,
    redirectCount,
    pagesFetched,
    readerUsed,
    readerStatus,
    totalItems: collected.length,
    htmlLength: html.length,
    textLength: pageText.length,
    sample: sampleAround(pageText, "شروع", 450),
    startCount: countOccurrences(pageText, "شروع"),
    locationCount: countOccurrences(pageText, "📍"),
    babolCount: countOccurrences(normalize(pageText), "بابل"),
    codeCount: countOccurrences(normalize(pageText), "کد"),
    rawSample: html.slice(0, 500).replace(/\s+/g, " ").trim()
  };

  return deduplicate(collected);
}

// لینک صفحات بعدی را از خود صفحه اول پیدا می‌کند؛ اگر نبود، الگوی ?page=N امتحان می‌شود
function discoverPageUrls(html, baseUrl) {
  const found = new Map();
  const hrefPattern = /href\s*=\s*["']([^"']+)["']/gi;
  let match;

  while ((match = hrefPattern.exec(String(html))) !== null) {
    const href = decodeHtml(match[1]);
    const number = pageNumberOf(href);
    if (number > 1 && number <= MAX_SOURCE_PAGES && !found.has(number)) {
      try {
        found.set(number, safeRedirectUrl(href, baseUrl));
      } catch (error) {
        // لینک نامعتبر نادیده گرفته می‌شود
      }
    }
  }

  if (found.size) {
    const numbers = [...found.keys()].sort((a, b) => a - b);
    const template = found.get(numbers[0]);
    const last = Math.min(numbers[numbers.length - 1], MAX_SOURCE_PAGES);
    for (let i = 2; i <= last; i++) {
      if (!found.has(i)) found.set(i, applyPageNumber(template, i));
    }
    return [...found.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1]);
  }

  const guesses = [];
  for (let i = 2; i <= MAX_SOURCE_PAGES; i++) guesses.push(withQueryPage(baseUrl, i));
  return guesses;
}

function pageNumberOf(href) {
  const query = String(href).match(/[?&](?:page|paged|pagenum|pg|p)=([0-9]{1,3})(?:&|$)/i);
  if (query) return Number(query[1]);
  const path = String(href).match(/\/page\/([0-9]{1,3})\/?(?:[?#]|$)/i);
  if (path) return Number(path[1]);
  return 0;
}

function applyPageNumber(url, number) {
  if (/[?&](?:page|paged|pagenum|pg|p)=[0-9]+/i.test(url)) {
    return url.replace(/([?&](?:page|paged|pagenum|pg|p)=)[0-9]+/i, `$1${number}`);
  }
  if (/\/page\/[0-9]+/i.test(url)) {
    return url.replace(/\/page\/[0-9]+/i, `/page/${number}`);
  }
  return withQueryPage(url, number);
}

function withQueryPage(url, number) {
  return `${url}${String(url).includes("?") ? "&" : "?"}page=${number}`;
}

// دریافت متن صفحه از طریق پراکسی متن‌خوان (r.jina.ai). این مسیر معمولاً از
// چالش‌های ضدربات عبور می‌کند و متن رندرشدهٔ صفحه را برمی‌گرداند که parseOutages
// می‌تواند مستقیماً روی آن کار کند.
async function fetchViaReader(targetUrl) {
  assertAllowedUrl(targetUrl);
  const response = await fetch(READER_PROXY + targetUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept": "text/plain, text/html;q=0.9, */*;q=0.8",
      "X-Return-Format": "text"
    },
    cf: { cacheEverything: false, cacheTtl: 0 }
  });
  const text = await response.text();
  return { ok: response.ok, status: response.status, text };
}

async function fetchSourceHtml(initialUrl) {
  let currentUrl = initialUrl;
  let cookie = "";
  let referer = "https://www.google.com/";

  for (let redirectCount = 0; redirectCount <= 6; redirectCount++) {
    assertAllowedUrl(currentUrl);
    const response = await fetch(currentUrl, {
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.7,en;q=0.6",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
        "Referer": referer,
        ...(cookie ? { "Cookie": cookie } : {})
      },
      cf: { cacheEverything: false, cacheTtl: 0 }
    });

    cookie = mergeCookies(cookie, response.headers.get("set-cookie"));

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`Redirect ${response.status} without Location`);
      referer = currentUrl;
      currentUrl = safeRedirectUrl(location, currentUrl);
      continue;
    }

    const html = await response.text();
    const javascriptCookies = extractJavaScriptCookies(html);
    if (javascriptCookies.length) {
      cookie = mergeCookiePairs(cookie, javascriptCookies);
    }

    const redirectTarget = extractHtmlRedirect(html);
    if (redirectTarget && /redirecting/i.test(html)) {
      referer = currentUrl;
      currentUrl = safeRedirectUrl(redirectTarget, currentUrl);
      continue;
    }

    if (javascriptCookies.length && /redirecting|location\.reload|reload\s*\(/i.test(html)) {
      referer = currentUrl;
      continue;
    }

    return { response, html, finalUrl: currentUrl, redirectCount };
  }

  throw new Error("Too many redirects from source website");
}

function extractHtmlRedirect(html) {
  const patterns = [
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url\s*=\s*([^"'>\s;]+)[^"']*["']/i,
    /(?:window\.)?location\.replace\(\s*["'`]([^"'`]+)["'`]\s*\)/i,
    /(?:window\.)?location\.href\s*=\s*["'`]([^"'`]+)["'`]/i,
    /(?:window\.)?location\s*=\s*["'`]([^"'`]+)["'`]/i,
    /<a[^>]+href=["']([^"']+)["'][^>]*>\s*(?:Redirecting|Continue)/i
  ];
  for (const pattern of patterns) {
    const match = String(html).match(pattern);
    if (match?.[1]) return decodeHtml(match[1]);
  }
  return null;
}

function extractJavaScriptCookies(html) {
  const result = [];
  const source = String(html);
  const variables = new Map();

  const variablePattern = /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']*)["']\s*;/g;
  let variableMatch;
  while ((variableMatch = variablePattern.exec(source)) !== null) {
    variables.set(variableMatch[1], decodeJsString(variableMatch[2]));
  }

  const setCookiePattern = /setCookie\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']\s*,/gi;
  let match;
  while ((match = setCookiePattern.exec(source)) !== null) {
    result.push([decodeJsString(match[1]), decodeJsString(match[2])]);
  }

  const variableCallPattern = /setCookie\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*,/gi;
  while ((match = variableCallPattern.exec(source)) !== null) {
    const name = variables.get(match[1]);
    const value = variables.get(match[2]);
    if (name !== undefined && value !== undefined) result.push([name, value]);
  }

  const mixedCallPattern = /setCookie\(\s*(["'][^"']*["']|[A-Za-z_$][\w$]*)\s*,\s*(["'][^"']*["']|[A-Za-z_$][\w$]*)\s*,/gi;
  while ((match = mixedCallPattern.exec(source)) !== null) {
    const name = resolveSimpleJsToken(match[1], variables);
    const value = resolveSimpleJsToken(match[2], variables);
    if (name !== undefined && value !== undefined) result.push([name, value]);
  }

  const directPattern = /document\.cookie\s*=\s*["']([^"']+)["']/gi;
  while ((match = directPattern.exec(source)) !== null) {
    const pair = decodeJsString(match[1]).split(";", 1)[0];
    const index = pair.indexOf("=");
    if (index > 0) result.push([pair.slice(0, index).trim(), pair.slice(index + 1).trim()]);
  }

  const unique = new Map();
  for (const [name, value] of result) {
    if (name && name !== "cname") unique.set(name, value);
  }
  return [...unique.entries()];
}

function resolveSimpleJsToken(token, variables) {
  const value = String(token).trim();
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))) {
    return decodeJsString(value.slice(1, -1));
  }
  return variables.get(value);
}

function decodeJsString(value) {
  return String(value)
    .replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([\\"'])/g, "$1");
}

function mergeCookiePairs(existing, pairs) {
  const jar = new Map();
  for (const pair of String(existing || "").split(/;\s*/).filter(Boolean)) {
    const index = pair.indexOf("=");
    if (index > 0) jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  for (const [name, value] of pairs) jar.set(name, value);
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function safeRedirectUrl(target, base) {
  const next = new URL(target, base);
  const allowed = new URL(SOURCE_URL).hostname;
  if (next.hostname !== allowed && next.hostname !== `www.${allowed}`) {
    throw new Error(`Blocked external redirect to ${next.hostname}`);
  }
  return next.toString();
}

function mergeCookies(existing, setCookie) {
  const jar = new Map();
  for (const pair of String(existing || "").split(/;\s*/).filter(Boolean)) {
    const index = pair.indexOf("=");
    if (index > 0) jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  if (setCookie) {
    const cookies = String(setCookie).split(/,(?=\s*[^;,=]+=[^;,]+)/);
    for (const item of cookies) {
      const pair = item.split(";", 1)[0].trim();
      const index = pair.indexOf("=");
      if (index > 0) jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function htmlToText(html) {
  return decodeHtml(String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|li|article|section|header|footer|main|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " "));
}

function decodeHtml(value) {
  const named = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    zwnj: "\u200c", ndash: "–", mdash: "—", hellip: "…"
  };
  return value
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&#x([0-9a-f]+);/gi, (_, number) => String.fromCodePoint(parseInt(number, 16)))
    .replace(/&([a-z]+);/gi, (entity, name) => named[name.toLowerCase()] ?? entity);
}

function parseOutages(rawText) {
  const text = normalize(rawText)
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n");

  const entries = [];
  const pattern = /شروع\s*([۰-۹0-9]{1,2})\s*[:：]\s*([۰-۹0-9]{2})[\s\S]{0,80}?پایان\s*(?:تقریبی)?\s*([۰-۹0-9]{1,2})\s*[:：]\s*([۰-۹0-9]{2})[\s\S]{0,1600}?📍\s*([^\n]{1,100}?)\s*([۰-۹0-9]{4}\s*\/\s*[۰-۹0-9]{1,2}\s*\/\s*[۰-۹0-9]{1,2})/g;

  let match;
  let previousEnd = 0;
  while ((match = pattern.exec(text)) !== null) {
    const before = text.slice(Math.max(previousEnd, match.index - 2500), match.index);
    const after = text.slice(pattern.lastIndex, pattern.lastIndex + 250);
    const dayMatch = before.match(/(?:📅\s*)?(امروز|فردا)\s*([\s\S]*)$/);
    const day = cleanField(dayMatch?.[1] || "");
    let address = cleanField(dayMatch?.[2] || before);
    address = address
      .replace(/^.*?(?:برنامه[ \u200c]?ری  ی شده|در حال خاموشی|پایان یاف  ه)/, "")
      .replace(/^.*?ذخیره/, "")
      .replace(/[🟡📅]/g, "")
      .trim();

    const city = cleanField(match[5]);
    if (!address || address.length > 2000 || !city || city.length > 80) continue;

    // کد منطقه: روی کارت سایت مرجع نوشته می‌شود (مثلاً «کد ۳۵» یا «منطقه ۳۵»)
    const code = findRegionCode(address);

    entries.push({
      status: detectStatus(before),
      day,
      address: stripCodeFromAddress(address),
      code,
      startTime: toPersianDigits(`${match[1]}:${match[2]}`),
      endTime: toPersianDigits(`${match[3]}:${match[4]}`),
      city,
      date: toPersianDigits(match[6].replace(/\s+/g, ""))
    });
    previousEnd = pattern.lastIndex;
  }

  return deduplicate(entries);
}

// جست‌وجوی کد منطقه در نزدیک‌ترین متن به رکورد
// کد منطقه در سایت مرجع به‌صورت پیشوند متن کارت نوشته می‌شود：«038- میدان مادر، حر ۱۴…»
function findRegionCode(address) {
  const text = normalizeDigits(cleanField(address));
  const prefix = text.match(/^\s*([0-9]{2,4})\s*[-\u2013\u2014\u0640]/);
  if (prefix) return formatCode(prefix[1]);

  const inline = text.match(/(?:\u06a9\u062f|\u0645\u0646\u0637\u0642\u0647|#)\s*[:\uff1a]?\s*([0-9]{1,4})/);
  if (inline) return formatCode(inline[1]);

  return "";
}

// پیشوند کد از ابتدای آدرس حذف می‌شود تا دوبار نمایش داده نشود
function stripCodeFromAddress(address) {
  const text = cleanField(address);
  return cleanField(normalizeDigits(text).replace(/^\s*[0-9]{2,4}\s*[-\u2013\u2014\u0640]\s*/, "")) || text;
}

function tail(value, length) {
  const text = String(value || "");
  return text.slice(Math.max(0, text.length - length));
}

function detectStatus(text) {
  if (/در حال خاموشی/.test(text)) return "در حال خاموشی";
  if (/پایان یافته/.test(text)) return "پایان یافته";
  return "برنامه‌ریزی شده";
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  return String(text).split(needle).length - 1;
}

function sampleAround(text, needle, length = 450) {
  const index = String(text).indexOf(needle);
  if (index < 0) return String(text).slice(0, length).replace(/\s+/g, " ").trim();
  return String(text)
    .slice(Math.max(0, index - 160), index + length)
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// جست‌وجو و تطبیق
// ---------------------------------------------------------------------------
function filterOutages(outages, query) {
  const needle = searchKey(query);
  if (!needle) return outages;
  return outages.filter(item =>
    searchKey(`${item.city} ${item.address} ${item.date} ${item.day}`).includes(needle) ||
    (item.code && sameCode(item.code, needle))
  );
}

function filterByCode(outages, query) {
  const code = codeKey(query);
  if (!code) return [];
  return outages.filter(item => sameCode(item.code, code));
}

function isCodeQuery(value) {
  const text = normalizeDigits(cleanField(value)).replace(/^\u06a9\u062f\s*/, "").trim();
  return /^[0-9]{1,4}$/.test(text);
}

function extractCode(value) {
  const text = normalizeDigits(cleanField(value));
  const match = text.match(/([0-9]{1,4})/);
  return match ? formatCode(match[1]) : "";
}

// مقایسه دقیق شهر — رفع باگ بابل / بابلسر
// در نسخه قبلی از includes() استفاده می‌شد و چون «بابلسر» شامل «بابل» است،
// هر دو شهر یکی دیده می‌شدند. حالا مقایسه دقیقاً برابری کامل است.
function cityKey(value = "") {
  return searchKey(value)
    .replace(/^(شهرستان|شهر|بخش)\s+/, "")
    .replace(/\s+/g, "");
}

function sameCity(first, second) {
  const a = cityKey(first);
  const b = cityKey(second);
  return !!a && a === b;
}

function matchesAnyCity(item, cities) {
  if (!cities || !cities.length) return true;
  return cities.some(city => sameCity(item.city, city));
}

function matchesDay(item, day, targetDate) {
  return normalizeDigits(item.date) === normalizeDigits(targetDate) ||
    searchKey(item.day) === searchKey(day);
}

function searchKey(value = "") {
  return normalize(value)
    .replace(/[\u200c\u200f]/g, " ")
    .replace(/[،,:؛()\-_/]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// ارسال پیام
// ---------------------------------------------------------------------------
async function sendSearchResponse(chatId, results, title, query) {
  if (!results.length) {
    await sendMessage(chatId, `🔍 برای «${escapeHtml(query)}» موردی پیدا نشد.`, MAIN_KEYBOARD);
  } else {
    await sendResults(chatId, results.slice(0, 20), title);
  }
}

function countGroups(results) {
  return new Set(results.map(item =>
    `${cityKey(item.city)}|${codeKey(item.code)}|${searchKey(item.address)}`
  )).size;
}

// مرتب‌سازی کارت‌ها: اول امروز، بعد فردا؛ هر کدام بر اساس ساعت شروع
function sortCards(results) {
  return [...results].sort((first, second) => {
    const dayRank = value => (String(value.day || "").includes("فردا") ? 1 : 0);
    if (dayRank(first) !== dayRank(second)) return dayRank(first) - dayRank(second);
    const dateDiff = String(first.date || "").localeCompare(String(second.date || ""));
    if (dateDiff !== 0) return dateDiff;
    return (minutesOfTime(first.startTime) ?? 0) - (minutesOfTime(second.startTime) ?? 0);
  });
}

// ساعت فعلی تهران برحسب دقیقه از نیمه‌شب
function tehranMinutesNow() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tehran",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function minutesOfTime(value) {
  const match = normalizeDigits(String(value || "")).match(/([0-9]{1,2}):([0-9]{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

// وضعیت زنده کارت مثل خود سایت: آماده باش / در حال خاموشی / پایان یافته
function cardStatus(item) {
  const start = minutesOfTime(item.startTime);
  const end = minutesOfTime(item.endTime);
  const now = tehranMinutesNow();
  const isTomorrow = String(item.day || "").includes("فردا");

  if (start === null || end === null) return { icon: "🟡", label: "آماده باش", minutesLeft: null };
  if (isTomorrow) return { icon: "🟡", label: "آماده باش", minutesLeft: (1440 - now) + start };
  if (now < start) return { icon: "🟡", label: "آماده باش", minutesLeft: start - now };
  if (now < end) return { icon: "🔴", label: "در حال خاموشی", minutesLeft: end - now };
  return { icon: "✅", label: "پایان یافته", minutesLeft: null };
}

function humanDuration(minutes) {
  if (minutes === null || minutes < 0) return "";
  if (minutes < 1) return "کمتر از یک دقیقه";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours && rest) return `${toPersianDigits(hours)} ساعت و ${toPersianDigits(rest)} دقیقه`;
  if (hours) return `${toPersianDigits(hours)} ساعت`;
  return `${toPersianDigits(rest)} دقیقه`;
}

// کارت کامل خاموشی، دقیقاً مثل کارت سایت مرجع
function formatCard(item) {
  const status = cardStatus(item);
  const codeLabel = item.code ? `${toPersianDigits(item.code)}- ` : "";
  const countdown = status.minutesLeft === null
    ? ""
    : status.label === "در حال خاموشی"
      ? `⏳ زمان تا پایان تقریبی: <b>${humanDuration(status.minutesLeft)} دیگر</b>\n`
      : `⏳ زمان تا شروع قطعی: <b>${humanDuration(status.minutesLeft)} دیگر</b>\n`;

  return `────────────────────
${status.icon} <b>${status.label}</b>${item.day ? `  •  📅 ${escapeHtml(item.day)}` : ""}

<b>${escapeHtml(codeLabel)}</b>${escapeHtml(item.address)}

🕐 شروع: <b>${escapeHtml(item.startTime)}</b>  ◀  پایان تقریبی: <b>${escapeHtml(item.endTime)}</b>
${countdown}📍 ${escapeHtml(item.city)}  •  ${escapeHtml(item.date)}
`;
}

async function sendResults(chatId, results, title, inlineKeyboard) {
  const chunks = [];
  let current = `⚡ <b>${escapeHtml(title)}</b>\n\n`;

  for (const item of results) {
    const block = formatCard(item) + "\n";

    if ((current + block).length > 3800) {
      chunks.push(current);
      current = block;
    } else {
      current += block;
    }
  }

  if (current.trim()) chunks.push(current);

  let lastMessage = null;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    lastMessage = await sendMessage(chatId, chunks[i], isLast ? (inlineKeyboard || MAIN_KEYBOARD) : undefined);
  }
  return lastMessage;
}

async function sendMessage(chatId, text, replyMarkup) {
  return telegram("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });
}

async function editMessage(chatId, messageId, text, replyMarkup) {
  try {
    return await telegram("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });
  } catch {
    return sendMessage(chatId, text, replyMarkup);
  }
}

async function answerCallbackQuery(callbackQueryId, text) {
  try {
    return await telegram("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text: text || ""
    });
  } catch {
    return null;
  }
}

async function telegram(method, payload) {
  const response = await fetch(`${TELEGRAM_API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method}: ${JSON.stringify(result)}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// ابزارهای کمکی
// ---------------------------------------------------------------------------
function persianDateInTehran(addDays = 0) {
  const date = new Date(Date.now() + addDays * 86400000);
  const parts = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}/${values.month}/${values.day}`;
}

function normalizeDigits(value = "") {
  return String(value)
    .replace(/[۰-۹]/g, digit => "۰۱۲۳۴۵۶۷۸۹".indexOf(digit))
    .replace(/[٠-٩]/g, digit => "٠١٢٣٤٥٦٧٨٩".indexOf(digit));
}

function normalize(value = "") {
  return String(value)
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ة/g, "ه")
    .replace(/ۀ/g, "ه")
    .replace(/\u00a0/g, " ");
}

function cleanField(value = "") {
  return normalize(value).replace(/\s+/g, " ").trim();
}

function deduplicate(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.city}|${item.date}|${item.startTime}|${item.address}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function toPersianDigits(value) {
  return String(value).replace(/\d/g, d => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function chunk(items, size) {
  const result = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

// ---------------------------------------------------------------------------
// Named exports for unit testing (safe: pure helpers only, no side effects).
// The Cloudflare runtime only uses the `export default` above.
// ---------------------------------------------------------------------------
export {
  escapeHtml,
  safeRedirectUrl,
  assertAllowedUrl,
  toPersianDigits,
  normalizeDigits,
  formatCode,
  pageNumberOf,
  constantTimeEqual
};
