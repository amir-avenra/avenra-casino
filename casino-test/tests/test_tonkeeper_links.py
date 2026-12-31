# -*- coding: utf-8 -*-
from payment_completion.deeplinks import ton_transfer_links, tonkeeper_buttons


def test_tonkeeper_link_format_nano_and_encoded_comment():
    links = ton_transfer_links("UQabc", 50_000_000, "wd_a b/c")
    assert links["ton"] == "ton://transfer/UQabc?amount=50000000&text=wd_a%20b%2Fc"
    assert links["tonkeeper"] == (
        "https://app.tonkeeper.com/transfer/UQabc"
        "?amount=50000000&text=wd_a%20b%2Fc")


def test_tonkeeper_buttons_are_url_buttons():
    rows = tonkeeper_buttons("UQabc", 1, "dep_x", label="واریز")
    assert rows[0][0]["url"].startswith("https://app.tonkeeper.com/transfer/")
    assert rows[1][0]["url"].startswith("ton://transfer/")
    assert all("callback_data" not in b for row in rows for b in row)


def test_admin_send_buttons_single_no_second_wallet():
    rows = tonkeeper_buttons("UQabc", 1, "wd_x", include_ton=False)
    assert len(rows) == 1 and len(rows[0]) == 1
    assert rows[0][0]["url"].startswith("https://app.tonkeeper.com/transfer/")
