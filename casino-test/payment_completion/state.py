"""Persistent watcher state (cursor + processed markers), atomic JSON file.

The cursor records, per watcher, the last chain position fully processed
and the correlation/withdrawal ids already handed to the ledger, so a
restart after an outage resumes instead of re-crediting or re-settling.
Writes are atomic (tmp file + os.replace); a corrupt state file fails
closed with StateError instead of silently resetting to zero.
"""
import json
import os


class StateError(Exception):
    pass


class WatcherState:
    def __init__(self, path=None):
        self.path = path
        self.data = {"cursor_seq": 0, "processed": [], "alerts": []}
        if path and os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as fh:
                    loaded = json.load(fh)
            except Exception as exc:
                raise StateError("watcher_state_corrupt") from exc
            if not isinstance(loaded, dict) or "cursor_seq" not in loaded:
                raise StateError("watcher_state_corrupt")
            self.data.update(loaded)

    def save(self):
        if not self.path:
            return
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.data, fh, ensure_ascii=False, sort_keys=True)
        os.replace(tmp, self.path)

    @property
    def cursor_seq(self):
        return self.data["cursor_seq"]

    def advance_cursor(self, seq):
        if type(seq) is int and seq > self.data["cursor_seq"]:
            self.data["cursor_seq"] = seq
            self.save()

    def mark_processed(self, key):
        if key not in self.data["processed"]:
            self.data["processed"].append(key)
            self.save()

    def was_processed(self, key):
        return key in self.data["processed"]

    def alert(self, kind, detail, now):
        entry = {"kind": kind, "detail": detail, "at": now}
        self.data["alerts"].append(entry)
        self.save()
        return entry
