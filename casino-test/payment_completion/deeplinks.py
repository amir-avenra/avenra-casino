# -*- coding: utf-8 -*-
"""TON transfer deep links (Tonkeeper/Keeper).

Format verified against Keeper/TON deep-link docs:
  {prefix}transfer/{address}?amount={nanocoins}&text={url-encoded comment}
Prefixes: ton://, https://app.tonkeeper.com/ (legacy, still compatible).
Amount is integer nano; comment is URL-encoded UTF-8.
"""
from urllib.parse import quote


def ton_transfer_links(address, amount_nano, comment):
    if not address or type(amount_nano) is not int or amount_nano <= 0:
        raise ValueError("address and positive integer amount_nano required")
    q = f"?amount={amount_nano}&text={quote(str(comment), safe='')}"
    return {
        "ton": f"ton://transfer/{address}{q}",
        "tonkeeper": f"https://app.tonkeeper.com/transfer/{address}{q}",
    }


def tonkeeper_buttons(address, amount_nano, comment, label="ارسال با Tonkeeper",
                      include_ton=True):
    links = ton_transfer_links(address, amount_nano, comment)
    rows = [[{"text": f"💎 {label}", "url": links["tonkeeper"]}]]
    if include_ton:
        rows.append([{"text": "باز کردن در ولت TON", "url": links["ton"]}])
    return rows
