# -*- coding: utf-8 -*-
"""متن‌ها و وضعیت‌های ربات پرداخت جدا (فقط تست) — هماهنگ با outbox دفتر واحد.

قرارداد: ورودی هر ردیف outbox با topic/status/amount_nano/audience است.
- audience=admin (alert/switch) هرگز متن کاربر نمی‌گیرد و در تاریخچهٔ مینی‌اپ نمی‌آید.
- وضعیت‌های میانی همان یک پیام وضعیتِ correlation_id را ویرایش می‌کنند (edit)؛
  پیام تازه (new) فقط برای نتیجهٔ نهایی و درخواست تأیید مدیر است.
- مبلغ همیشه از amount_nano قالب‌بندی می‌شود؛ nano خام به کاربر نشان داده نمی‌شود.
- همهٔ متن‌های کاربر برچسب «تستی» دارند تا با پول واقعی اشتباه نشوند.
- دلیل داخلی (reason) خام به کاربر نشان داده نمی‌شود.
هیچ ارسال واقعی در این ماژول نیست؛ فقط متن و وضعیت برمی‌گرداند.
"""

# topic -> status -> (delivery, history_label, bot_text)
# delivery: "edit" = ویرایش پیام وضعیت موجود، "new" = پیام تازه
TEXTS = {
    "deposit": {
        "created": ("edit", "واریز تستی ساخته شد",
                    "🧪 واریز تستی ساخته شد\nمبلغ: {amount}\nبرای ادامه، پرداخت تستی را در مهلت تعیین‌شده انجام بده."),
        "awaiting_network": ("edit", "در انتظار شبکه",
                             "🧪 واریز تستی در انتظار شبکه است\nمبلغ: {amount}\nهنوز چیزی به موجودی اضافه نشده."),
        "pending": ("edit", "در حال تأیید شبکه",
                    "🧪 واریز تستی دیده شد و در حال تأیید شبکه است\nمبلغ: {amount}\nبعد از قطعی‌شدن، موجودی شارژ می‌شود."),
        "confirmed": ("new", "واریز تستی قطعی شد",
                      "✅ واریز قطعی شد\nمبلغ: {amount}\nموجودی شارژ شد."),
        "failed": ("new", "واریز تستی ناموفق",
                   "❌ واریز تستی ناموفق بود\nمبلغ: {amount}\nچیزی از موجودی کم یا به آن اضافه نشد."),
        "expired": ("new", "واریز تستی منقضی شد",
                    "⌛ مهلت این واریز تمام شد و دیگر معتبر نیست؛ روی آن پول نفرست.\nمبلغ: {amount}\nشناسه: {correlation_id}\nاگر لازم است، یک واریز تازه بساز."),
    },
    "withdrawal": {
        # requested یعنی «در صف تأیید مدیر» و پیام دوم جدا ساخته نمی‌شود.
        "requested": ("edit", "برداشت تستی در صف تأیید مدیر",
                      "🧪 درخواست برداشت تستی ثبت شد و در صف تأیید مدیر است\nمبلغ: {amount}\nمبلغ تا تعیین تکلیف قفل می‌ماند."),
        "approved": ("edit", "برداشت تستی تأیید شد",
                     "🧪 برداشت تستی تأیید شد\nمبلغ: {amount}\nدر مرحلهٔ ارسال است."),
        # signing شامل broadcast هم هست؛ متن جدا برای broadcast ساخته نمی‌شود.
        "signing": ("edit", "برداشت تستی در حال ارسال",
                    "🧪 برداشت تستی در حال ارسال است\nمبلغ: {amount}"),
        "confirmed": ("new", "برداشت تستی انجام شد",
                      "✅ برداشت تستی انجام شد\nمبلغ: {amount}"),
        "failed": ("new", "برداشت تستی ناموفق؛ مبلغ برگشت",
                   "❌ برداشت تستی ناموفق بود\nمبلغ: {amount}\nمبلغ به موجودی تست برگشت."),
        "rejected": ("new", "برداشت تستی رد شد؛ مبلغ برگشت",
                     "❌ درخواست برداشت تستی رد شد\nمبلغ: {amount}\nمبلغ قفل‌شده به موجودی تست برگشت."),
    },
}

# متن‌های ثابت ربات پرداخت (شروع ربات / خطای دائمی ۴۰۳ در تاریخچهٔ مینی‌اپ)
BOT_NOT_STARTED_HISTORY = "برای دریافت پیام‌های پرداخت، اول ربات پرداخت را شروع کن."
ADMIN_APPROVAL_REQUEST = ("درخواست برداشت تستی در انتظار تأیید مدیر است.\nمبلغ: {amount}"
                          "\nکاربر: {user_id}\nمقصد: {destination}\nشناسه: {withdrawal_id}")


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


def render(payload: dict) -> dict | None:
    """ردیف outbox -> {delivery, history_label, text} یا None برای مخاطب مدیر.

    payload: topic, status, amount_nano, audience (و user_id/correlation_id که
    فرستنده برای مقصد و ویرایش پیام وضعیت لازم دارد و اینجا دست نمی‌خورد).
    """
    if payload.get("audience") == "admin" or payload.get("topic") in ("alert", "switch"):
        return None  # هشدار داخلی مدیر: نه پیام کاربر، نه تاریخچهٔ مینی‌اپ
    topic, status = payload.get("topic"), payload.get("status")
    try:
        delivery, label, template = TEXTS[topic][status]
    except KeyError:
        raise ValueError(f"unknown topic/status: {topic}/{status}") from None
    amount = format_amount(payload["amount_nano"])  # مبلغ در همهٔ وضعیت‌ها الزامی است
    text = template.format(amount=amount,
                           correlation_id=payload.get("correlation_id", "-"))
    if topic == "deposit" and status == "confirmed" and \
            payload.get("received_amount_nano") is not None:
        # Actual-amount credit: show requested vs received vs credited so a
        # fee-deducted 0.0999 (for a 0.1 request) is never confusing.
        text = ("✅ واریز قطعی شد\n"
                f"مبلغ درخواستی: {format_amount(payload['requested_amount_nano'])}\n"
                f"مبلغ رسیده: {format_amount(payload['received_amount_nano'])}\n"
                f"مبلغ شارژشده: {format_amount(payload['credited_amount_nano'])}\n"
                "موجودی به اندازهٔ مبلغ واقعی رسیده شارژ شد.")
        if payload.get("excess_amount_nano"):
            text += (f"\nمبلغ اضافهٔ {format_amount(payload['excess_amount_nano'])} "
                     "بالای سقف است و برای بررسی دستی ثبت شد.")
    if topic == "withdrawal" and payload.get("manual"):
        # Real manual-signing withdrawal: never label it mock/test.
        if status == "confirmed":
            text = ("✅ برداشت انجام شد\n"
                    f"مبلغ: {amount}\n"
                    "تراکنش روی شبکه قطعی شد و مبلغ قفل‌شده تسویه شد.")
            label = "برداشت انجام شد"
        elif status == "failed" and payload.get("reason") == \
                "manual_timeout_refund":
            text = ("⌛ مهلت ارسال برداشت تمام شد و تراکنشی روی شبکه "
                    "دیده نشد.\n"
                    f"مبلغ: {amount}\n"
                    "مبلغ قفل‌شده به موجودی‌ات برگشت؛ دیگر روی این "
                    "درخواست پول نفرست.")
            label = "برداشت منقضی شد؛ مبلغ برگشت"
        elif status == "signing":
            text = ("⚠️ برداشت تأیید شد و منتظر ارسال دستی خودت از "
                    f"اپ ولت کازینو است\nمبلغ: {amount}")
            label = "منتظر ارسال دستی برداشت"
    return {"delivery": delivery, "history_label": label, "text": text}
