# -*- coding: utf-8 -*-
"""متن‌های /queue و /approved و /history مدیر. فقط خواندن و نمایش.

هیچ نوشتنی روی دفتر نیست. امضا، دلیل داخلی و شناسهٔ تأییدکننده نشان
داده نمی‌شود. دلار فقط معادل نمایشی با قیمت سرور است.
"""
from unified.core import NANO, UnifiedLedger

from .texts import format_amount

QUEUE_PAGE = 10
LIST_PAGE = 8

_WHERE = {
    "q": "status='requested'",
    "a": "status IN ('approved','signing')",
    "h": "1=1",
}
_TITLE = {
    "a": "✅ برداشت‌های تأیید شده و در حال ارسال (هنوز قطعی نشده)",
    "h": "🧾 تاریخچهٔ برداشت‌ها",
}


def page_rows(ledger, kind, page, size):
    """(rows, page, pages, total). صف: قدیمی‌ترین اول؛ بقیه: تازه‌ترین اول."""
    where = _WHERE[kind]
    total = ledger.conn.execute(
        f"SELECT COUNT(*) FROM withdrawals WHERE {where}").fetchone()[0]
    pages = max(1, (total + size - 1) // size)
    page = max(1, min(page, pages))
    order = "ASC" if kind == "q" else "DESC"
    rows = [dict(r) for r in ledger.conn.execute(
        f"SELECT * FROM withdrawals WHERE {where} "
        f"ORDER BY created_at {order}, withdrawal_id {order} LIMIT ? OFFSET ?",
        (size, (page - 1) * size))]
    return rows, page, pages, total


def status_label(row):
    status = row["status"]
    if status == "signing":
        # ارسال دستی: دفتر هیچ مدرکی ندارد که تراکنش فرستاده شده است.
        if row["signature"] == UnifiedLedger.MANUAL_SIGNATURE:
            return "📤 تأیید شده — منتظر ارسال تو / قطعی‌شدن"
        return "📤 تأیید شده — ارسال شد، هنوز قطعی نشده"
    if status == "failed":
        if row["reason"] == "manual_timeout_refund":
            return "⌛ منقضی شد — مبلغ برگشت"
        return "⚠️ ناموفق — مبلغ برگشت"
    return {"requested": "⏳ در انتظار تأیید مدیر",
            "approved": "☑️ تأیید شده — هنوز ارسال نشده",
            "confirmed": "✅ قطعی شد",
            "rejected": "❌ رد شد — مبلغ برگشت"}.get(status, status)


def usd_text(amount_nano, price):
    usd = (price or {}).get("usd")
    if not usd:
        return "≈ $—"
    value = amount_nano / NANO * usd  # فقط نمایش؛ وارد هیچ محاسبهٔ پولی نمی‌شود
    text = "< $0.01" if value < 0.01 else f"≈ ${value:.2f}"
    return text + (" (آخرین قیمت)" if price.get("stale") else "")


def item_text(ledger, row, price, now, mask, time_text, status=None):
    lines = [status or status_label(row)]
    if row["amount_nano"] >= getattr(ledger, "withdrawal_alert_amount",
                                     5 * NANO):
        lines.append("🚨 مبلغ بزرگ — با دقت بررسی کن")
    lines += [
        f"مبلغ: {format_amount(row['amount_nano'])} "
        f"({usd_text(row['amount_nano'], price)})",
        f"کاربر: {row['user_id']}",
        f"مقصد: {mask(row['destination'])}",
        f"زمان ثبت: {time_text(row['created_at'])}",
        f"شناسه: {row['withdrawal_id']}",
    ]
    if row["status"] == "signing" and \
            row["signature"] == UnifiedLedger.MANUAL_SIGNATURE:
        if row["expires_at"] and now > row["expires_at"]:
            lines.append("⛔ مهلت ارسال گذشته — دیگر نفرست.")
        else:
            lines.append(f"مهلت ارسال: {time_text(row['expires_at'])}")
            lines.append("دکمهٔ «ارسال برداشت با Tonkeeper» در پیام "
                         "«برداشت تأیید شد» است. اگر فرستاده‌ای، دوباره نفرست.")
    return "\n".join(lines)


def list_view(ledger, kind, page, price, now, mask, time_text):
    """/approved (a) و /history (h): (متن، دکمه‌های صفحه‌بندی)."""
    rows, page, pages, total = page_rows(ledger, kind, page, LIST_PAGE)
    if not total:
        return _TITLE[kind] + "\nموردی نیست.", []
    head = f"{_TITLE[kind]}\nتعداد: {total}"
    if pages > 1:
        head += f" | صفحهٔ {page} از {pages}"
    text = "\n\n".join([head] + [
        item_text(ledger, r, price, now, mask, time_text) for r in rows])
    nav = []
    if page > 1:
        nav.append({"text": "⬅️ تازه‌تر",
                    "callback_data": f"pg:{kind}:{page - 1}"})
    if page < pages:
        nav.append({"text": "قدیمی‌تر ➡️",
                    "callback_data": f"pg:{kind}:{page + 1}"})
    return text, [nav] if nav else []
