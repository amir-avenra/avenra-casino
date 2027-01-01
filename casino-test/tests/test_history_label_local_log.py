"""Regression: stale local demo log must not mix into real-money feed.

Amir played poker; recent-wins showed «شرط مسابقه حکم -0.25 GRAM» and
«خروج از مسابقه حکم — امتیاز منفی» on top of correct poker rows. Those
were demo-game rows persisted in localStorage (bb_local_log) and
re-rendered above the server feed in ledger-test mode.
"""
from pathlib import Path

HTML = (Path(__file__).resolve().parents[1]
        / "casino" / "public" / "casino-mini-app.html").read_text(encoding="utf-8")


def test_addlog_noop_in_ledger_mode():
    i = HTML.index("function addLog(text, amount){")
    assert "if (window.__ledgerTestMode) return;" in HTML[i:i + 600]


def test_local_log_purged_in_ledger_mode():
    i = HTML.index("function shellRenderLocalLog(feed) {")
    block = HTML[i:i + 700]
    assert "__ledgerTestMode" in block
    assert "removeItem('bb_local_log')" in block


def test_authed_ledger_mode_purges_and_rerenders():
    i = HTML.index("window.__ledgerTestMode = !!m.ledgerTest;")
    block = HTML[i:i + 700]
    assert "removeItem('bb_local_log')" in block
    assert "shellRenderFeed" in block


def test_server_feed_labels_per_game():
    server = (Path(__file__).resolve().parents[1]
              / "casino" / "server.js").read_text(encoding="utf-8")
    assert "pushFeed({ game: 'پوکر'" in server
    assert "pushFeed({ game: 'حکم'" in server
