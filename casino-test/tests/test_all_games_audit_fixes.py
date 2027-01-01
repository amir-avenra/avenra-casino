"""All-games audit fixes (2027-01-01): static guards + nardi cube history."""
import os
import re

from casino_test.adapter import CasinoLedgerAdapter
from unified.core import NANO, UnifiedLedger

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HTML = open(os.path.join(ROOT, "casino/public/casino-mini-app.html"),
            encoding="utf-8").read()
SERVER = open(os.path.join(ROOT, "casino/server.js"), encoding="utf-8").read()
CRASH = open(os.path.join(ROOT, "casino/src/crash.js"), encoding="utf-8").read()


def test_demo_delta_preserved_across_coins_push():
    assert "var demoDelta = 0" in HTML
    assert "demoDelta += delta" in HTML
    assert "balance = n + (window.__ledgerTestMode ? 0" in HTML
    assert HTML.count("balance = j.coins + (window.__ledgerTestMode ? 0 : demoDelta)") == 2


def test_crash_cancel_reachable_and_stakes_mirror_ui():
    waiting = HTML.index('(CR.phase === "waiting" || CR.myBetNext)){\n          betBtn.textContent = "لغو شرط · "')
    held = HTML.index('CR.phase !== "crashed"){\n          betBtn.textContent = "شرط بسته شد')
    assert waiting < held
    assert "CRASH_STAKES = [10, 25, 50]" in CRASH
    assert '["#crashCashHint", "inline"]' in HTML
    # crash settle records feed + stats, draw recorded too
    assert "store.pushFeed({ game: 'کرش'" in SERVER
    assert "store.recordMatch(userId, 'draw', 0)" in SERVER


def test_trade_no_listener_accumulation_and_usdt_labels():
    assert "if (b.dataset.bound) return; b.dataset.bound" in HTML
    assert '+ " USDT"' in HTML
    assert 'Math.abs(diff).toFixed(2) + " GRAM"' not in HTML
    assert 'return (d >= 0 ? "+$" : "−$")' in HTML
    assert "100 GRAM" not in HTML.split("trHeroTitle")[1][:400]


def test_penalty_race_entry_and_stale_result_guards():
    assert "m.type === 'error' && PK.queued && !PK.match" in HTML
    assert SERVER.count("penalty_dequeued") >= 5
    assert "PK._leftMatchId" in HTML and "RACE._leftMatchId" in HTML
    assert "penQueueTxt" in HTML and "raceQueueTxt" in HTML
    assert "سود خالص" in HTML  # penalty win shows net, not only gross pot


def test_hokm_nardi_ledger_free_local_and_join_guards():
    assert "!window.__ledgerTestMode && balance < HK.bet" in HTML
    assert "تمرینی رایگان" in HTML
    assert "HKO._joinPending" in HTML and "ONL._joinPending" in HTML
    assert "شروع بازی تمرینی رایگان" in HTML
    # nardi modal replacement settles previous promise; resign disabled then
    assert "modalResolve" in HTML
    assert '$q("bgResignBtn").disabled = !!modalOpen' in HTML
    # fresh balance before nardi stateFor (cube false-insufficient)
    assert "const coins = await coinsOf(userId, true);\n  send(c.ws, { type: 'nardi_state'" in SERVER


def test_wheel_odds_and_recredit():
    assert "شانس برد ۱۰٪" in HTML
    assert "if (ledger.enabled && r.prize > 0)" in SERVER
    assert "ledger.enabled && !r.alreadySpun && r.prize" not in SERVER


def test_double_settle_guards_and_feed_labels():
    assert "if (mm._recorded) return; // double onEnd" in SERVER
    assert "if (mm._settledOnce) return;" in SERVER
    for label in ("'تخته‌نرد'", "'مسابقهٔ ترید'", "'مسابقهٔ ماشین'"):
        assert label in SERVER


def test_avatars_painted_all_games():
    assert "window.paintAvatar" in HTML
    for needle in ("paintAvatar(nameEl", "paintAvatar(raceEl('raceOppAv')",
                   'paintAvatar($("av0")', 'paintAvatar($q("bgOppAv")',
                   'paintAvatar($q("bgMeAv")'):
        assert needle in HTML, needle
    assert ".phone .pen-coins{display:block" in HTML


def test_nardi_cube_history_one_net_row():
    led = UnifiedLedger(caps={"per_tx_cap": 10 * NANO,
                              "user_daily_cap": 50 * NANO,
                              "global_daily_cap": 90 * NANO})
    a = CasinoLedgerAdapter(led, enabled=True)
    a.mock_bind_wallet(222, "MOCK_WALLET_A", now=1_800_000_000)
    a.mock_deposit(222, 200, "d1", "a" * 64, now=1_800_000_000)
    a.hold_bet(222, 25, "nardi:m9:222", now=1_800_000_001)
    a.hold_bet(222, 25, "nardi:m9:222:cube2", now=1_800_000_002)
    # in progress: one review row with total held
    items = [i for i in a.history(222, filter="game")["items"]]
    assert len(items) == 1
    assert items[0]["title"] == "تخته‌نرد" and items[0]["status"] == "review"
    assert items[0]["amount_nano"] == -50 * (NANO // 100)
    # winner: pot 100 on base, extra settles 0 -> net +50, still one row
    a.settle_bet("nardi:m9:222", 100, now=1_800_000_003)
    a.settle_bet("nardi:m9:222:cube2", 0, now=1_800_000_004)
    items = [i for i in a.history(222, filter="game")["items"]]
    assert len(items) == 1
    assert items[0]["amount_nano"] == 50 * (NANO // 100)
    assert items[0]["note"] == "برد"
