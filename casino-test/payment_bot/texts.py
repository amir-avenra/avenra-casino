# -*- coding: utf-8 -*-
"""متن‌ها و وضعیت‌های ربات پرداخت جدا (فقط تست) — هماهنگ با outbox دفتر واحد.

قرارداد: ورودی هر ردیف outbox با topic/status/amount_nano/audience است.
- audience=admin (alert/switch) هرگز متن کاربر نمی‌گیرد و در تاریخچهٔ مینی‌اپ نمی‌آید.
- وضعیت‌های میانی همان یک پیام وضعیتِ correlation_id را ویرایش می‌کنند (edit)؛
  پیام تازه (new) فقط برای نتیجهٔ نهایی و درخواست تأیید مدیر است.
- مبلغ همیشه از amount_nano قالب‌بندی می‌شود؛ nano خام به کاربر نشان داده نمی‌شود.
- در حالت تست (mock) همهٔ متن‌های کاربر برچسب «تست» دارند؛ در حالت واقعی ندارند.
- دلیل داخلی (reason) خام به کاربر نشان داده نمی‌شود.
هیچ ارسال واقعی در این ماژول نیست؛ فقط متن و وضعیت برمی‌گرداند.
"""

# topic -> status -> (delivery, history_label, bot_text)
# delivery: "edit" = ویرایش پیام وضعیت موجود، "new" = پیام تازه
# نام وضعیت‌ها با مینی‌اپ یکی است.
TEXTS = {
    "deposit": {
        "created": ("edit", "در انتظار پرداخت",
                    "⏳ در انتظار پرداخت\nمبلغ: {amount}\nتا پایان مهلت پرداخت کن."),
        "awaiting_network": ("edit", "در انتظار پرداخت",
                             "⏳ در انتظار پرداخت\nمبلغ: {amount}\nاگر فرستادی، صبر کن."),
        "pending": ("edit", "در حال بررسی شبکه",
                    "🔎 در حال بررسی شبکه\nمبلغ: {amount}\nصبر کن تا به موجودی اضافه شود."),
        "confirmed": ("new", "انجام شد",
                      "✅ انجام شد — واریز قطعی شد\nمبلغ: {amount}\nبه موجودی‌ات اضافه شد."),
        "failed": ("new", "رد شد",
                   "❌ رد شد — واریز تأیید نشد\nمبلغ: {amount}\nموجودی‌ات تغییر نکرد.\nاگر پول فرستادی، به پشتیبانی پیام بده."),
        "expired": ("new", "منقضی شد",
                    "⌛ منقضی شد — مهلت تمام شد\nمبلغ: {amount}\nدیگر پول نفرست.\nاگر قبلاً فرستادی، به پشتیبانی پیام بده.\nشناسه: {correlation_id}"),
    },
    "withdrawal": {
        # requested یعنی «در صف تأیید مدیر» و پیام دوم جدا ساخته نمی‌شود.
        "requested": ("edit", "در انتظار تأیید",
                      "⏳ برداشت در انتظار تأیید\nمبلغ: {amount}\nتو چیزی نفرست؛ منتظر مدیر بمان."),
        "approved": ("edit", "در حال ارسال",
                     "📤 برداشت در حال ارسال\nمبلغ: {amount}\nتأیید شد؛ تو کاری نکن."),
        # signing شامل broadcast هم هست؛ متن جدا برای broadcast ساخته نمی‌شود.
        "signing": ("edit", "در حال ارسال",
                    "📤 برداشت در حال ارسال\nمبلغ: {amount}\nمدیر می‌فرستد؛ تو کاری نکن."),
        "confirmed": ("new", "انجام شد",
                      "✅ برداشت انجام شد\nمبلغ: {amount}"),
        "failed": ("new", "رد شد",
                   "❌ برداشت رد شد — ارسال ناموفق\nمبلغ: {amount}\nبه موجودی‌ات برگشت."),
        "rejected": ("new", "رد شد",
                     "❌ برداشت رد شد\nمبلغ: {amount}\nبه موجودی‌ات برگشت."),
    },
}

# متن‌های ثابت ربات پرداخت (شروع ربات / خطای دائمی ۴۰۳ در تاریخچهٔ مینی‌اپ)
BOT_NOT_STARTED_HISTORY = "برای دریافت پیام‌ها، اول ربات پرداخت را شروع کن."
ADMIN_APPROVAL_REQUEST = ("⏳ برداشت در انتظار تأیید\nمبلغ: {amount}"
                          "\nکاربر: {user_id}\nمقصد: {destination}\nشناسه: {withdrawal_id}")
TEST_MARK = "🧪 تست"
_NANO = 1_000_000_000


def usd_text(amount_nano, price):
    """معادل دلاری؛ فقط نمایش، وارد هیچ محاسبهٔ پولی نمی‌شود."""
    usd = (price or {}).get("usd")
    if not usd:
        return "≈ $—"
    value = amount_nano / _NANO * usd
    text = "< $0.01" if value < 0.01 else f"≈ ${value:.2f}"
    return text + (" (آخرین قیمت)" if price.get("stale") else "")


def money_text(amount_nano, price):
    return f"{format_amount(amount_nano)} {usd_text(amount_nano, price)}"


def format_amount(amount_nano: int) -> str:
    """nano صحیح -> نمایش دقیق اعشاری (GRAM)، بدون گردکردن.

    فقط صفرهای انتهاییِ بخش کسری حذف می‌شوند؛ مثلاً 99_900_000 دقیقاً
    «0.0999» و 99_999_999 دقیقاً «0.099999999» می‌شود، نه «0.1».
    """
    if type(amount_nano) is not int or amount_nano < 0:
        raise ValueError("amount_nano must be a non-negative int")
    whole, frac = divmod(amount_nano, 1_000_000_000)
    if frac == 0:
        return f"{whole} GRAM"
    return f"{whole}.{frac:09d}".rstrip("0") + " GRAM"


def render(payload: dict, price: dict | None = None,
           real: bool = False) -> dict | None:
    """ردیف outbox -> {delivery, history_label, text} یا None برای مخاطب مدیر.

    payload: topic, status, amount_nano, audience (و user_id/correlation_id که
    فرستنده برای مقصد و ویرایش پیام وضعیت لازم دارد و اینجا دست نمی‌خورد).
    price: قیمت سرور فقط برای نمایش دلار. real: حالت واقعی (بدون برچسب تست).
    """
    if payload.get("audience") == "admin" or payload.get("topic") in ("alert", "switch"):
        return None  # هشدار داخلی مدیر: نه پیام کاربر، نه تاریخچهٔ مینی‌اپ
    topic, status = payload.get("topic"), payload.get("status")
    try:
        delivery, label, template = TEXTS[topic][status]
    except KeyError:
        raise ValueError(f"unknown topic/status: {topic}/{status}") from None
    amount = money_text(payload["amount_nano"], price)  # مبلغ در همهٔ وضعیت‌ها الزامی است
    text = template.format(amount=amount,
                           correlation_id=payload.get("correlation_id", "-"))
    if topic == "deposit" and status == "confirmed" and \
            payload.get("received_amount_nano") is not None:
        # Actual-amount credit: show requested vs received vs credited so a
        # fee-deducted 0.0999 (for a 0.1 request) is never confusing.
        requested = payload["requested_amount_nano"]
        received = payload["received_amount_nano"]
        credited = payload["credited_amount_nano"]
        lines = ["✅ انجام شد — واریز قطعی شد"]
        if requested == received == credited:
            lines.append(f"مبلغ: {money_text(credited, price)}")
        else:
            lines += [f"مبلغ درخواستی: {format_amount(requested)}",
                      f"مبلغ رسیده: {format_amount(received)}",
                      f"مبلغ شارژشده: {money_text(credited, price)}"]
        lines.append("به موجودی‌ات اضافه شد.")
        if payload.get("excess_amount_nano"):
            lines.append(f"{format_amount(payload['excess_amount_nano'])} "
                         "بالای سقف بود؛ مدیر بررسی می‌کند.")
        text = "\n".join(lines)
    manual = topic == "withdrawal" and bool(payload.get("manual"))
    if manual and status == "failed" and \
            payload.get("reason") == "manual_timeout_refund":
        text = f"⌛ برداشت منقضی شد\nمبلغ: {amount}\nبه موجودی‌ات برگشت."
        label = "منقضی شد"
    if not (real or manual):
        text = f"{TEST_MARK}\n{text}"
    return {"delivery": delivery, "history_label": label, "text": text}
