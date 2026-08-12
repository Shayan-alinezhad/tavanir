<div align="center">

## Language / زبان 🌐

🇮🇷 **فارسی (صفحهٔ فعلی)**  |  🇬🇧 [Read in English](./README.en.md)

[![Persian](https://img.shields.io/badge/🇮🇷_PERSIAN-CURRENT_PAGE-2ea44f?style=for-the-badge)](./README.md)
[![English](https://img.shields.io/badge/🇬🇧_ENGLISH-CLICK_HERE-555?style=for-the-badge)](./README.en.md)

---

# ⚡ ربات تلگرام خاموشی برق (Cloudflare Workers)

### Bargheto — Baboliha Power Outage Telegram Bot

رباتی که برنامهٔ خاموشی برق سایت بابلیها را می‌خواند و اجازه می‌دهد کاربران بر اساس شهر و کد جست‌وجو کنند و هر شب اعلان خودکار بگیرند. کاملاً روی یک Cloudflare Worker به همراه دیتابیس D1 اجرا می‌شود.

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)
![Node](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-Bot_API-26A5E4?logo=telegram&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-7%2F7_passing-2ea44f)
![Security](https://img.shields.io/badge/Security_Score-82%2F100-brightgreen)
![License](https://img.shields.io/badge/License-MIT-blue)
![PRs](https://img.shields.io/badge/PRs-Welcome-brightgreen)

[امکانات](#-امکانات) • [معماری](#-معماری) • [نصب](#-نصب) • [راه‌اندازی دیتابیس](#-راهاندازی-دیتابیس) • [انتشار](#-انتشار) • [تنظیمات](#-متغیرها-و-رازها) • [امنیت](#-امنیت) • [سوالات متداول](#-عیبیابی)

</div>

---

## ✨ امکانات

- جست‌وجوی خاموشی بر اساس شهر و کد
- ذخیرهٔ شهرها و کدهای موردعلاقه برای هر کاربر
- اعلان خودکار شبانه با Cron Trigger (به همراه جلوگیری از ارسال تکراری)
- پنل مدیریت `/admin` با احراز هویت HTTP Basic (آمار کاربران، خروجی CSV، ارسال همگانی)
- اسکرپ مقاوم با fallback از طریق پراکسی متن‌خوان وقتی سایت مرجع مسدود می‌کند
- کش داخلی خاموشی‌ها و محدودیت نرخ برای هر کاربر

## 🏗 معماری

```
Telegram  --webhook-->  Cloudflare Worker (src/worker.js)  -->  D1 (bargheto)
                              |  اسکرپ (فقط دامنهٔ مجاز)
                              v
                        baboliha.ir  (+ fallback: r.jina.ai)
Cron Triggers  -->  scheduled()  اعلان شبانه
```

- نقاط ورود: `fetch` (HTTP) و `scheduled` (کران).
- مرز اعتماد: هر درخواست HTTP نامعتمد است. وب‌هوک با مسیر مخفی و هدر مخفی احراز می‌شود.
- ذخیره‌سازی: Cloudflare D1 با نام binding برابر `bargheto`.
- رازها: فقط در زمان اجرا از `env` خوانده می‌شوند (`configure(env)`).

## 📦 پیش‌نیازها

- Node.js نسخهٔ ۲۰ یا بالاتر (برای تست و ابزارهای محلی)
- حساب Cloudflare با Workers و D1
- توکن ربات از BotFather
- Wrangler (با `npm i` نصب می‌شود) یا داشبورد Cloudflare

## 🔐 متغیرها و رازها

موارد زیر را به‌صورت **راز رمزنگاری‌شده** تنظیم کنید (هرگز در `wrangler.toml` یا Git نگذارید):

| نام | نوع | کاربرد |
|-----|-----|--------|
| `BOT_TOKEN` | secret | توکن ربات تلگرام از BotFather |
| `WEBHOOK_SECRET` | secret | رشتهٔ تصادفی که به‌عنوان مسیر مخفی وب‌هوک استفاده می‌شود |
| `TELEGRAM_SECRET_TOKEN` | secret | رشتهٔ تصادفی که تلگرام در هدر `X-Telegram-Bot-Api-Secret-Token` می‌فرستد |
| `ADMIN_PASSWORD` | secret | رمز پنل `/admin` (اگر خالی باشد پنل غیرفعال می‌شود) |
| `ADMIN_USERNAME` | var (اختیاری) | نام کاربری ادمین، پیش‌فرض `admin` |

کاراکترهای مجاز برای `WEBHOOK_SECRET` و `TELEGRAM_SECRET_TOKEN`: فقط `A-Z a-z 0-9 _ -`.

## 💻 نصب

```bash
npm install
cp .dev.vars.example .dev.vars   # مقادیر خودتان را وارد کنید (هرگز کامیت نکنید)
npm run check                    # بررسی نحوی
npm test                         # تست‌های واحد
npm run dev                      # اجرای محلی با wrangler
```

## 🗄 راه‌اندازی دیتابیس

```bash
wrangler d1 create bargheto
# database_id بازگشتی را در wrangler.toml قرار دهید
wrangler d1 execute bargheto --file=migrations/0001_init.sql
```

ربات ساختار جدول‌ها را در زمان اجرا نیز به‌صورت خودکار می‌سازد (`ensureDatabase()`).

## 🚀 انتشار

### روش الف — Wrangler CLI

```bash
wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
wrangler secret put TELEGRAM_SECRET_TOKEN
wrangler secret put ADMIN_PASSWORD
wrangler deploy
```

### روش ب — داشبورد Cloudflare (بدون CLI)

1. Workers & Pages ← ورکر شما ← Edit code ← محتوای `src/worker.js` را جای‌گذاری کنید ← Deploy.
2. Settings ← Variables and Secrets ← چهار راز بالا را از نوع Secret اضافه کنید.
3. Settings ← Bindings ← یک D1 binding با نام `bargheto` اضافه کنید.
4. Settings ← Triggers ← دو Cron Trigger با مقادیر `0 22 * * *` و `30 3 * * *` بسازید.

### ثبت وب‌هوک (یک بار)

این آدرس را در مرورگر باز کنید (با مقادیر خودتان):

```
https://YOUR-WORKER.workers.dev/setup?secret=YOUR_WEBHOOK_SECRET
```

باید `{"ok": true, ...}` ببینید. سپس در تلگرام `/start` بزنید.

## 🌐 مسیرها

| مسیر | احراز هویت | کاربرد |
|------|------------|--------|
| `POST /webhook/<WEBHOOK_SECRET>` | مسیر مخفی + هدر مخفی | آپدیت‌های تلگرام |
| `GET /setup?secret=<WEBHOOK_SECRET>` | secret در query | ثبت وب‌هوک و دستورها |
| `GET /admin` | HTTP Basic | پنل مدیریت |
| `GET /cron/run?secret=<WEBHOOK_SECRET>` | secret در query | اجرای دستی اعلان |
| `GET /cron/reset?secret=<WEBHOOK_SECRET>` | secret در query | پاک‌سازی حافظهٔ ارسال |
| `GET /health` | ندارد | فقط بررسی سلامت (بدون داده) |

## 🛡 امنیت

- هیچ رازی در سورس نیست؛ همه از `env` خوانده می‌شوند.
- وب‌هوک با مسیر مخفی و هدر `X-Telegram-Bot-Api-Secret-Token` احراز می‌شود.
- احراز هویت ادمین با مقایسهٔ زمان‌ثابت؛ پنل هنگام نبود رمز غیرفعال است.
- درخواست‌های خروجی فقط به دامنهٔ مرجع مجازند (ضد SSRF).
- محدودیت نرخ برای هر کاربر و کش پنج‌دقیقه‌ای خاموشی‌ها.
- تمام کوئری‌های D1 پارامتری هستند.

جزئیات در `SECURITY.md`، `SECURITY_AUDIT.md` و `PRODUCTION_SECURITY_CHECKLIST.md`.

## ❓ عیب‌یابی

- ربات بعد از انتشار جواب نمی‌دهد: مطمئن شوید هر چهار راز تنظیم شده‌اند، سپس `/setup?secret=...` را دوباره باز کنید.
- خطای 403 در `/setup`: مقدار `secret` با `WEBHOOK_SECRET` یکی نیست.
- `/debug` صفر رکورد نشان می‌دهد: سایت مرجع تغییر کرده یا مسدود کرده؛ معمولاً fallback بازیابی می‌کند.
- خطای 503 در پنل: `ADMIN_PASSWORD` تنظیم نشده است.

## 📄 مجوز

MIT
