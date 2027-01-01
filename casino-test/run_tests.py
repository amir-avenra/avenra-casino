"""Run all tests without pytest installed (this VM has no pytest).

Provides the two pytest features the suites use (fixture, raises), imports
tests/test_unified.py (existing 24) and tests/test_casino_adapter.py (new),
injects fixtures by parameter name, and prints exact pass/fail counts.
With real pytest available, `python3 -m pytest -q tests` works identically.
"""
import contextlib
import importlib.util
import os
import sys
import traceback
import types

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)

# --- minimal pytest stub (fixture / raises only) ---
pytest_stub = types.ModuleType("pytest")


def _fixture(*dargs, **dkwargs):
    def wrap(fn):
        fn._is_fixture = True
        return fn
    return wrap(dargs[0]) if dargs and callable(dargs[0]) else wrap


@contextlib.contextmanager
def _raises(exc):
    try:
        yield
    except exc:
        return
    raise AssertionError(f"expected {exc.__name__} to be raised")


pytest_stub.fixture = _fixture
pytest_stub.raises = _raises
sys.modules.setdefault("pytest", pytest_stub)


def load(name):
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(ROOT, "tests", name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(mod):
    import pathlib
    import tempfile
    fixtures = {n: getattr(mod, n) for n in dir(mod)
                if getattr(getattr(mod, n), "_is_fixture", False)}
    fixtures["tmp_path"] = lambda: pathlib.Path(tempfile.mkdtemp())
    class _MP:
        def __init__(self): self._undo=[]
        def setattr(self,obj,name,val):
            self._undo.append((obj,name,getattr(obj,name))); setattr(obj,name,val)
        def undo(self):
            for obj,name,val in reversed(self._undo): setattr(obj,name,val)
    fixtures["monkeypatch"] = _MP
    passed = failed = 0
    for name in sorted(dir(mod)):
        if not name.startswith("test_"):
            continue
        fn = getattr(mod, name)
        kwargs = {p: fixtures[p]() for p in fn.__code__.co_varnames
                  [:fn.__code__.co_argcount] if p in fixtures}
        try:
            fn(**kwargs)
            passed += 1
            print(f"PASS {mod.__name__}::{name}")
        except Exception:
            failed += 1
            print(f"FAIL {mod.__name__}::{name}")
            traceback.print_exc()
    return passed, failed


if __name__ == "__main__":
    total_p = total_f = 0
    for suite in ("test_unified", "test_casino_adapter",
                  "test_payment_bot_flow", "test_ledger_backup",
                  "test_payment_completion",
                  "test_payment_gaps",
                  "test_payment_bot_service", "test_real_deposit",
                  "test_real_withdrawal", "test_per_user_wallet",
                  "test_tonkeeper_links", "test_backup_and_caps",
                  "test_backup_send", "test_history", "test_admin_views",
                 "test_history_label_local_log",
                 "test_all_games_audit_fixes"):
        p, f = run(load(suite))
        print(f"{suite}: {p} passed, {f} failed")
        total_p += p
        total_f += f
    print(f"TOTAL: {total_p} passed, {total_f} failed")
    sys.exit(1 if total_f else 0)
