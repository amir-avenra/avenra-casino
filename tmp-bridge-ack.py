#!/usr/bin/env python3
"""Read-only Telegram relay bridge.

Runs on Amir's own server with a low-value/spare Telegram account.
Muse never receives the Telegram API credentials or session; it only
queries this bridge with a separate bearer token.

Endpoints (all require Authorization: Bearer <BRIDGE_TOKEN>):
  GET /health
  GET /me
  GET /messages?channel=@toolais&limit=20&after_id=0
  GET /search?q=text&limit=20          (global message search)
  GET /peers?q=text&limit=20           (global peer/channel search)

Channel reading is read-only: no joining, reacting, or marking read.
The only send path is POST /send, hard-restricted to OWNER_ID
(Amir's EmpierBlum account) so Muse can reply to him as Daniel.
"""
import asyncio
import base64
import hmac
import json
import os
import random
import re
import sys
import time as _time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE = Path(__file__).resolve().parent


def load_env():
    env_file = BASE / ".env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env()
API_ID = os.environ.get("TELEGRAM_API_ID", "")
API_HASH = os.environ.get("TELEGRAM_API_HASH", "")
BRIDGE_TOKEN = os.environ.get("BRIDGE_TOKEN", "")
PORT = int(os.environ.get("BRIDGE_PORT", "8787"))
OWNER_ID = int(os.environ.get("OWNER_ID", "6547069720"))  # @EmpierBlum
OWNER_USERNAME = os.environ.get("OWNER_USERNAME", "@EmpierBlum")
TEAM_GROUP_TITLE = os.environ.get("TEAM_GROUP_TITLE", "تیم کور")
# Instant bridge acknowledgement (2027-01-01): the 5s hook wakes the agent,
# but the agent turn can queue/start late, so Amir saw silence. The bridge
# itself acks Amir's Team Core messages immediately; the agent then does
# the work and must NOT send a second ack when this bridge ack exists.
TEAM_INSTANT_ACK = os.environ.get("TEAM_INSTANT_ACK", "1") != "0"
TEAM_ROLE = os.environ.get("TEAM_ROLE", "").strip().lower()  # optional override
TEAM_ACK_TEXT = "رسید ✅ دارم بررسی می‌کنم."
SELF_ID = None
SELF_ROLE = TEAM_ROLE or None
SESSION = str(BASE / "relay.session")

client = None
loop = None


def make_client():
    from telethon import TelegramClient
    if not API_ID.isdigit() or not API_HASH:
        raise SystemExit("TELEGRAM_API_ID / TELEGRAM_API_HASH missing in .env")
    return TelegramClient(SESSION, int(API_ID), API_HASH)


def msg_dict(m):
    return {
        "id": m.id,
        "date_utc": m.date.astimezone(timezone.utc).isoformat() if m.date else None,
        "text": m.message or "",
        "views": getattr(m, "views", None),
        "forwards": getattr(m, "forwards", None),
        "reply_to": getattr(m.reply_to, "reply_to_msg_id", None) if m.reply_to else None,
        "has_media": bool(m.media),
        "media_type": type(m.media).__name__ if m.media else None,
    }


async def api_health():
    me = await client.get_me()
    return {"ok": True, "authorized": bool(me),
            "account_id": me.id if me else None,
            "username": getattr(me, "username", None) if me else None,
            "time_utc": datetime.now(timezone.utc).isoformat()}


async def api_messages(channel, limit, after_id, max_id=0, query=None):
    entity = await client.get_entity(channel)
    kwargs = {"limit": limit}
    if query:
        kwargs["search"] = query
    if after_id:
        kwargs["min_id"] = after_id
    if max_id:
        kwargs["max_id"] = max_id
    msgs = await client.get_messages(entity, **kwargs)
    out = [msg_dict(m) for m in msgs]
    out.reverse()  # chronological
    return {"channel": channel,
            "title": getattr(entity, "title", None),
            "username": getattr(entity, "username", None),
            "count": len(out), "messages": out}


async def api_search(q, limit):
    from telethon.tl.functions.messages import SearchGlobalRequest
    from telethon.tl.types import InputMessagesFilterEmpty, InputPeerEmpty
    res = await client(SearchGlobalRequest(
        q=q, filter=InputMessagesFilterEmpty(), min_date=None,
        max_date=None, offset_rate=0, offset_peer=InputPeerEmpty(),
        offset_id=0, limit=limit))
    chats = {c.id: c for c in getattr(res, "chats", [])}
    out = []
    for m in getattr(res, "messages", []):
        d = msg_dict(m)
        peer_id = getattr(m.peer_id, "channel_id", None) or getattr(m.peer_id, "chat_id", None) or getattr(m.peer_id, "user_id", None)
        chat = chats.get(peer_id)
        d["chat_title"] = getattr(chat, "title", None)
        d["chat_username"] = getattr(chat, "username", None)
        out.append(d)
    return {"query": q, "count": len(out), "messages": out}


async def api_peers(q, limit):
    from telethon.tl.functions.contacts import SearchRequest
    res = await client(SearchRequest(q=q, limit=limit))
    out = []
    for c in list(getattr(res, "chats", [])) + list(getattr(res, "users", [])):
        out.append({"id": c.id, "title": getattr(c, "title", None) or
                    " ".join(x for x in [getattr(c, "first_name", None),
                                         getattr(c, "last_name", None)] if x),
                    "username": getattr(c, "username", None),
                    "type": type(c).__name__})
    return {"query": q, "count": len(out), "peers": out}


async def api_inbox(limit, after_id):
    kwargs = {"limit": limit}
    if after_id:
        kwargs["min_id"] = after_id
    msgs = await client.get_messages(OWNER_USERNAME, **kwargs)
    out = [msg_dict(m) for m in msgs if not m.out]
    out.reverse()
    return {"count": len(out), "messages": out}


_inbox_cache = {"at": 0.0, "last_id": 0}


async def api_inbox_last():
    # Cache 10s so the fast hook does not hit Telegram every poll.
    now = _time.monotonic()
    if now - _inbox_cache["at"] < 10:
        return {"last_id": _inbox_cache["last_id"]}
    msgs = await client.get_messages(OWNER_USERNAME, limit=5)
    incoming = [m for m in msgs if not m.out]
    _inbox_cache["at"] = now
    _inbox_cache["last_id"] = incoming[0].id if incoming else 0
    return {"last_id": _inbox_cache["last_id"]}


WATCH_CHANNELS = ["@toolais", "@shinzu_updates", "@kittuotps", "@kittu_modz", "@AlStack", "@DonutsAi"]
_watch_cache = {"at": 0.0, "ids": {}}


async def api_watch_last():
    # Cache 120s: urgent-trigger probe, ids only, never content.
    now = _time.monotonic()
    if now - _watch_cache["at"] < 120 and _watch_cache["ids"]:
        return {"ids": _watch_cache["ids"]}
    ids = {}
    for ch in WATCH_CHANNELS:
        try:
            msgs = await client.get_messages(ch, limit=1)
            ids[ch] = msgs[0].id if msgs else 0
        except Exception:
            ids[ch] = _watch_cache["ids"].get(ch, 0)
    _watch_cache["at"] = now
    _watch_cache["ids"] = ids
    return {"ids": ids}


_inbox_event = None
_inbox_seen_id = 0


async def api_inbox_wait(since, timeout):
    """Long-poll: return as soon as a new owner message arrives (push via
    Telethon event handler), or after timeout with the current last id."""
    global _inbox_seen_id
    deadline = _time.monotonic() + max(1, min(55, timeout))
    while True:
        if _inbox_seen_id > since:
            return {"last_id": _inbox_seen_id, "new": True}
        remaining = deadline - _time.monotonic()
        if remaining <= 0:
            cur = await api_inbox_last()
            return {"last_id": cur["last_id"], "new": cur["last_id"] > since}
        _inbox_event.clear()
        try:
            await asyncio.wait_for(_inbox_event.wait(), timeout=remaining)
        except asyncio.TimeoutError:
            pass


async def api_send_media(data_b64, filename, caption):
    import io
    raw = base64.b64decode(data_b64)
    buf = io.BytesIO(raw)
    buf.name = filename or "media.jpg"
    try:
        async with client.action(OWNER_USERNAME, "photo"):
            await asyncio.sleep(random.uniform(2, 4))
    except Exception:
        pass
    sent = await client.send_file(OWNER_USERNAME, buf, caption=caption or None, link_preview=False)
    return {"sent": True, "message_id": sent.id}


def _dir_class(ch: str):
    """Bidi direction class of one char: 'R', 'L', or None (neutral)."""
    o = ord(ch)
    if (0x0600 <= o <= 0x06FF or 0x0750 <= o <= 0x077F
            or 0x08A0 <= o <= 0x08FF or 0xFB50 <= o <= 0xFDFF
            or 0xFE70 <= o <= 0xFEFF):
        return "R"
    if (0x0041 <= o <= 0x005A or 0x0061 <= o <= 0x007A
            or 0x0030 <= o <= 0x0039
            or 0x00C0 <= o <= 0x02FF or 0x0370 <= o <= 0x03FF
            or 0x0400 <= o <= 0x04FF):
        return "L"
    return None


def _needs_rtl_wrap(line: str) -> bool:
    """True if the line has RTL chars but its first strong char is LTR.

    Such a line renders as an LTR (left-aligned) paragraph in
    Telegram, even though its content is mostly Persian.
    """
    first_strong = None
    has_rtl = False
    for ch in line:
        cls = _dir_class(ch)
        if cls == "R":
            has_rtl = True
            if first_strong is None:
                first_strong = "R"
        elif cls == "L":
            if first_strong is None:
                first_strong = "L"
    return has_rtl and first_strong == "L"


def normalize_rtl(text: str) -> str:
    """Force RTL direction, line by line, for Persian/Arabic messages.

    (v2 — the v1 whole-message RLE...PDF wrap was NOT enough: an
    explicit embedding only sets the direction of the FIRST paragraph,
    so bullet lines starting with a Latin channel name (toolais,
    fork_bot_channel, Link_Digital, ...) still rendered LTR and
    left-aligned. Amir reported this again 2026-11-22 22:41 Tehran,
    msg 75533: "راست چین نیست متنت / یکم بهم ریختگی داره".)

    Each line that contains RTL characters but whose first strong
    character is Latin/digit gets an RLM (U+200F) prepended AND an
    RLE...PDF (U+202B...U+202C) wrap — both mechanisms, so the line
    renders as an RTL (right-aligned) paragraph. Lines that already
    start with a strong RTL character, lines with no RTL characters,
    and already-wrapped lines are left untouched. No visible character
    is changed. Applied at the single send chokepoint (send_pending),
    so it covers digests, instant reports and direct outbox messages.
    """
    if not text:
        return text
    out_lines = []
    for line in text.split("\n"):
        if (line.startswith("\u200f\u202b")
                or line.startswith("\u202b")
                or not _needs_rtl_wrap(line)):
            out_lines.append(line)
        else:
            out_lines.append("\u200f\u202b" + line + "\u202c")
    return "\n".join(out_lines)



async def api_send(text, reply_to):
    text = normalize_rtl(text)
    # Human-like pacing: brief typing pause before sending.
    try:
        async with client.action(OWNER_USERNAME, "typing"):
            await asyncio.sleep(random.uniform(2, 5))
    except Exception:
        await asyncio.sleep(2)
    sent = await client.send_message(OWNER_USERNAME, text, reply_to=reply_to, link_preview=False)
    try:
        await client.send_read_acknowledge(OWNER_USERNAME)
    except Exception:
        pass
    return {"sent": True, "message_id": sent.id}


async def api_team(limit, after_id):
    entity=None
    async for d in client.iter_dialogs():
        if getattr(d.entity,"title",None)==TEAM_GROUP_TITLE:
            entity=d.entity; break
    if entity is None:
        return {"found":False,"title":TEAM_GROUP_TITLE,"count":0,"messages":[]}
    kwargs={"limit":limit}
    if after_id: kwargs["min_id"]=after_id
    msgs=await client.get_messages(entity,**kwargs)
    try:
        await client.send_read_acknowledge(entity)
    except Exception:
        pass
    out=[]
    for m in msgs:
        d=msg_dict(m); d["sender_id"]=m.sender_id; out.append(d)
    out.reverse()
    return {"found":True,"title":TEAM_GROUP_TITLE,"chat_id":entity.id,"count":len(out),"messages":out}

TEAM_MEMBERS = {
    704758220: "amir",
    6123639323: "daniel",
    843244587: "kian",
    6794981633: "thersa",
}
TEAM_ALIASES = {
    "daniel": ("daniel", "دنیل", "@avenrapartners_daniel"),
    "kian": ("kian", "کیان", "@avenrapartners_kian"),
    "thersa": ("thersa", "theresa", "ترسا", "@howard_sa"),
}
_team_cache = {"at": 0.0, "last": {"last_id": 0}}

# --- instant acknowledgement -------------------------------------------
_ACK_STATE_FILE = BASE / "team-ack-state.json"
_ack_inflight = set()


def _ack_load():
    try:
        data = json.loads(_ACK_STATE_FILE.read_text(encoding="utf-8"))
        return set(int(x) for x in data.get("acked", []))
    except Exception:
        return set()


def _ack_save(acked):
    try:
        keep = sorted(acked)[-500:]
        tmp = _ACK_STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps({"acked": keep}), encoding="utf-8")
        tmp.replace(_ACK_STATE_FILE)
    except Exception:
        pass


def team_ack_decision(msg_id, sender_id, text, reply_sender_id, self_role,
                      acked_ids=()):
    """Pure decision: should THIS bridge instantly ack this message?

    Only Amir (704758220 or anonymous sender_id=None) is acked.
    Addressed to this bridge's owner -> ack. General / multiple with no
    single recipient -> only Kian (coordinator) acks, so a general
    message never gets three acks. Addressed solely to another member,
    own/team messages, and duplicates -> never ack.
    """
    if not TEAM_INSTANT_ACK or not self_role:
        return False
    if msg_id in acked_ids or msg_id in _ack_inflight:
        return False
    if sender_id is not None and sender_id != 704758220:
        return False
    addressed = _team_addressed(text or "", reply_sender_id)
    if addressed == self_role:
        return True
    if addressed in ("general", "multiple"):
        return self_role == "kian"
    return False


async def _team_maybe_ack(m, entity):
    """Send the instant ack for an Amir Team Core message, once."""
    if m is None or getattr(m, "out", False):
        return False
    reply_sender_id = None
    reply_to = getattr(m.reply_to, "reply_to_msg_id", None) if m.reply_to else None
    if reply_to:
        try:
            replied = await client.get_messages(entity, ids=reply_to)
            reply_sender_id = getattr(replied, "sender_id", None)
        except Exception:
            pass
    acked = _ack_load()
    if not team_ack_decision(m.id, m.sender_id, m.message or "",
                             reply_sender_id, SELF_ROLE, acked):
        return False
    _ack_inflight.add(m.id)
    try:
        await client.send_message(entity, TEAM_ACK_TEXT,
                                  reply_to=m.id, link_preview=False)
        acked.add(m.id)
        _ack_save(acked)
        return True
    except Exception:
        return False
    finally:
        _ack_inflight.discard(m.id)



def _team_addressed(text, reply_sender_id):
    """Who is this Amir message addressed to?

    Explicit addressee in the text outranks reply-to: Amir may reply to
    Daniel's message while telling Kian «کیان این موردی که به دنیل گفتم
    رو اعمال کن» — that is Kian's, and the «به دنیل گفتم» mention must
    not make Daniel the addressee. Reply-to decides only when the text
    names no explicit addressee.
    """
    lowered = (text or "").lower()
    # Collect every alias mention with its position.
    mentions = []  # (start, end, role)
    for role, aliases in TEAM_ALIASES.items():
        for alias in aliases:
            for m in re.finditer(re.escape(alias), lowered):
                mentions.append((m.start(), m.end(), role))
    mentions.sort()
    # Drop overlaps (e.g. username containing a name alias).
    deduped = []
    for start, end, role in mentions:
        if deduped and start < deduped[-1][1]:
            if end - start > deduped[-1][1] - deduped[-1][0]:
                deduped[-1] = (start, end, role)
            continue
        deduped.append((start, end, role))
    mentions = deduped

    def roles_in(items):
        seen = []
        for _, _, role in items:
            if role not in seen:
                seen.append(role)
        return seen

    # 1) Structured recipient line: «گیرنده: کیان» / "گیرنده: دنیل و ترسا".
    for line in lowered.splitlines():
        if "گیرنده" in line and (":" in line or "：" in line):
            part = re.split(r"[:：]", line, maxsplit=1)[-1]
            hits = [role for role, aliases in TEAM_ALIASES.items()
                    if any(alias in part for alias in aliases)]
            if len(hits) == 1:
                return hits[0]
            if len(hits) > 1:
                return "multiple"

    # 2) Vocative mentions: name opening the message/a line/a sentence,
    #    or name set off by a comma/colon («کیان، ...», «... دنیل: ...»).
    vocative = []
    for start, end, role in mentions:
        before = lowered[:start].rstrip(" \t\r\n،,.:؛;!?؟-–—«»()[]")
        after = lowered[end:end + 1]
        opens = (not before or lowered[:start].rstrip().endswith(("\n", ".", "!", "؟", "?"))
                 or before.endswith(("سلام", "هی", "لطفا", "لطفاً")))
        if opens or after in ("،", ",", ":", "："):
            vocative.append((start, end, role))
    # «کیان و دنیل و ترسا» — a leading name joined by «و» to others is
    # a multiple address, not a single vocative.
    if vocative and mentions:
        first = mentions[0]
        joined = [first]
        pos = first[1]
        for start, end, role in mentions[1:]:
            between = lowered[pos:start].strip(" \t\r\n،,")
            if between in ("و", "and", "&"):
                joined.append((start, end, role))
                pos = end
            else:
                break
        if len(roles_in(joined)) > 1:
            return "multiple"
    if vocative:
        hits = roles_in(vocative)
        return hits[0] if len(hits) == 1 else "multiple"

    # 3) Plain mentions, excluding references («به دنیل گفتم», «از ترسا
    #    پرسیدم», «دنیل گفت») which talk ABOUT a member, not TO them.
    plain = []
    for start, end, role in mentions:
        before = lowered[max(0, start - 12):start]
        after = lowered[end:end + 14]
        if re.search(r"(به|از|با|برای|درباره|راجع به)\s*$", before):
            continue
        if re.match(r"\s*(گفت|گفته|می‌گه|میگه|پرسید|فرستاد|نوشت)", after):
            continue
        plain.append((start, end, role))
    if plain:
        hits = roles_in(plain)
        return hits[0] if len(hits) == 1 else "multiple"

    # 4) No explicit addressee in text: reply-to owner decides.
    if reply_sender_id in TEAM_MEMBERS and TEAM_MEMBERS[reply_sender_id] != "amir":
        return TEAM_MEMBERS[reply_sender_id]
    return "general"


async def _team_last_from_message(m, entity):
    reply_sender_id = None
    reply_to = getattr(m.reply_to, "reply_to_msg_id", None) if m.reply_to else None
    if reply_to:
        try:
            replied = await client.get_messages(entity, ids=reply_to)
            reply_sender_id = getattr(replied, "sender_id", None)
        except Exception:
            pass
    return {
        "last_id": m.id,
        "sender": TEAM_MEMBERS.get(m.sender_id, "amir" if m.sender_id is None else "other"),
        "addressed_to": _team_addressed(m.message or "", reply_sender_id),
        "has_media": bool(m.media),
    }


async def api_team_last():
    """Tailnet-only hook probe: newest Team Core message metadata only.

    Never returns message text or any send capability. Cached briefly so a
    30-second hook poll does not hit Telegram on every poll; the Telethon
    event handler below refreshes the cache as soon as a message arrives.
    """
    now = _time.monotonic()
    if now - _team_cache["at"] < 10 and _team_cache["last"].get("last_id"):
        return _team_cache["last"]
    entity = None
    async for d in client.iter_dialogs():
        if getattr(d.entity, "title", None) == TEAM_GROUP_TITLE:
            entity = d.entity
            break
    if entity is None:
        return {"last_id": 0}
    msgs = await client.get_messages(entity, limit=1)
    if not msgs:
        return {"last_id": 0}
    last = await _team_last_from_message(msgs[0], entity)
    _team_cache["at"] = now
    _team_cache["last"] = last
    return last


async def api_team_send(text, reply_to=None):
    entity=None
    async for d in client.iter_dialogs():
        if getattr(d.entity,"title",None)==TEAM_GROUP_TITLE:
            entity=d.entity; break
    if entity is None:
        return {"sent":False,"error":"team group not found"}
    sent=await client.send_message(entity,text,reply_to=reply_to,link_preview=False)
    return {"sent":True,"message_id":sent.id,"chat_id":entity.id}

async def _team_entity():
    async for d in client.iter_dialogs():
        if getattr(d.entity, "title", None) == TEAM_GROUP_TITLE:
            return d.entity
    return None

async def api_team_edit(message_id, text):
    entity = await _team_entity()
    if entity is None:
        return {"edited": False, "error": "team group not found"}
    msg = await client.get_messages(entity, ids=message_id)
    if msg is None:
        return {"edited": False, "error": "message not found"}
    me = await client.get_me()
    if msg.sender_id != me.id:
        return {"edited": False, "error": "only own messages can be edited"}
    edited = await client.edit_message(entity, message_id, text, link_preview=False)
    return {"edited": True, "message_id": edited.id, "chat_id": entity.id}

async def api_team_pin(message_id):
    entity = await _team_entity()
    if entity is None:
        return {"pinned": False, "error": "team group not found"}
    await client.pin_message(entity, message_id, notify=False)
    return {"pinned": True, "message_id": message_id, "chat_id": entity.id}

async def api_team_media(data_b64, filename, caption, reply_to=None):
    import io
    entity=None
    async for d in client.iter_dialogs():
        if getattr(d.entity,"title",None)==TEAM_GROUP_TITLE:
            entity=d.entity; break
    if entity is None:
        return {"sent":False,"error":"team group not found"}
    raw=base64.b64decode(data_b64); buf=io.BytesIO(raw); buf.name=filename or "media.jpg"
    sent=await client.send_file(entity,buf,caption=caption or None,reply_to=reply_to,link_preview=False)
    return {"sent":True,"message_id":sent.id,"chat_id":entity.id}

async def api_team_media_download(message_id):
    import io, mimetypes
    entity=None
    async for d in client.iter_dialogs():
        if getattr(d.entity,"title",None)==TEAM_GROUP_TITLE:
            entity=d.entity; break
    if entity is None:
        return {"found":False,"error":"team group not found"}
    msg=await client.get_messages(entity, ids=message_id)
    if msg is None or not getattr(msg,"media",None):
        return {"found":False,"error":"message has no media"}
    buf=io.BytesIO()
    await client.download_media(msg, file=buf)
    raw=buf.getvalue()
    if not raw:
        return {"found":False,"error":"empty download"}
    if len(raw)>15_000_000:
        return {"found":False,"error":"media too large","size":len(raw)}
    name=None
    try:
        name=msg.file.name if msg.file else None
    except Exception:
        name=None
    mime=None
    try:
        mime=msg.file.mime_type if msg.file else None
    except Exception:
        mime=None
    if not name:
        ext=mimetypes.guess_extension(mime or "") or ".jpg"
        name=f"team-{message_id}{ext}"
    return {"found":True,"message_id":message_id,"filename":name,"mime_type":mime,"size":len(raw),"data_b64":base64.b64encode(raw).decode("ascii")}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        auth = self.headers.get("Authorization", "")
        token = auth[7:] if auth.startswith("Bearer ") else ""
        return bool(BRIDGE_TOKEN) and hmac.compare_digest(token, BRIDGE_TOKEN)

    def do_POST(self):
        if not self.authorized():
            return self.send_json(401, {"error": "unauthorized"})
        if urlparse(self.path).path not in ("/send", "/send-media", "/team-send", "/team-media", "/team-edit", "/team-pin"):
            return self.send_json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
            if urlparse(self.path).path == "/team-media":
                data_b64 = str(payload.get("data_b64", ""))
                if not data_b64 or len(data_b64) > 20_000_000:
                    return self.send_json(400, {"error": "data_b64 required (max ~15MB)"})
                result = asyncio.run_coroutine_threadsafe(api_team_media(data_b64, str(payload.get("filename", "media.jpg"))[:80], str(payload.get("caption", ""))[:1000], payload.get("reply_to") or None), loop).result(timeout=120)
                return self.send_json(200, result)
            if urlparse(self.path).path == "/send-media":
                data_b64 = str(payload.get("data_b64", ""))
                if not data_b64 or len(data_b64) > 20_000_000:
                    return self.send_json(400, {"error": "data_b64 required (max ~15MB)"})
                result = asyncio.run_coroutine_threadsafe(
                    api_send_media(data_b64, str(payload.get("filename", "media.jpg"))[:80],
                                   str(payload.get("caption", ""))[:1000]), loop).result(timeout=120)
                return self.send_json(200, result)
            text = str(payload.get("text", "")).strip()
            if urlparse(self.path).path == "/team-edit":
                if not text or not payload.get("message_id"):
                    return self.send_json(400, {"error": "message_id and text required"})
                result = asyncio.run_coroutine_threadsafe(api_team_edit(int(payload["message_id"]), text[:4000]), loop).result(timeout=60)
                return self.send_json(200, result)
            if urlparse(self.path).path == "/team-pin":
                if not payload.get("message_id"):
                    return self.send_json(400, {"error": "message_id required"})
                result = asyncio.run_coroutine_threadsafe(api_team_pin(int(payload["message_id"])), loop).result(timeout=60)
                return self.send_json(200, result)
            if urlparse(self.path).path == "/team-send":
                if not text:
                    return self.send_json(400, {"error": "text required"})
                result = asyncio.run_coroutine_threadsafe(api_team_send(text[:4000], payload.get("reply_to") or None), loop).result(timeout=60)
                return self.send_json(200, result)
            if not text:
                return self.send_json(400, {"error": "text required"})
            reply_to = payload.get("reply_to") or None
            result = asyncio.run_coroutine_threadsafe(
                api_send(text[:4000], reply_to), loop).result(timeout=60)
            self.send_json(200, result)
        except Exception as exc:
            self.send_json(502, {"error": type(exc).__name__, "detail": str(exc)[:300]})

    def do_GET(self):
        # Tailnet-only liveness probe for the fast hook: exposes only
        # the newest incoming message id, never any content.
        if urlparse(self.path).path in ("/inbox-last", "/watch-last", "/inbox-wait", "/team-last"):
            try:
                if urlparse(self.path).path == "/inbox-wait":
                    qs0 = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
                    coro0 = api_inbox_wait(int(qs0.get("since", "0") or 0),
                                           int(qs0.get("timeout", "50") or 50))
                    result = asyncio.run_coroutine_threadsafe(coro0, loop).result(timeout=70)
                else:
                    probe = {"/watch-last": api_watch_last, "/team-last": api_team_last}.get(
                        urlparse(self.path).path, api_inbox_last)
                    result = asyncio.run_coroutine_threadsafe(probe(), loop).result(timeout=30)
                return self.send_json(200, result)
            except Exception as exc:
                return self.send_json(502, {"error": type(exc).__name__})
        if not self.authorized():
            return self.send_json(401, {"error": "unauthorized"})
        u = urlparse(self.path)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            limit = max(1, min(100, int(qs.get("limit", "20"))))
            if u.path == "/health" or u.path == "/me":
                coro = api_health()
            elif u.path == "/messages":
                if not qs.get("channel"):
                    return self.send_json(400, {"error": "channel required"})
                coro = api_messages(qs["channel"], limit,
                                    int(qs.get("after_id", "0") or 0),
                                    int(qs.get("max_id", "0") or 0),
                                    qs.get("q") or None)
            elif u.path == "/team":
                coro = api_team(limit, int(qs.get("after_id", "0") or 0))
            elif u.path == "/team-media-download":
                if not qs.get("message_id"):
                    return self.send_json(400, {"error": "message_id required"})
                coro = api_team_media_download(int(qs["message_id"]))
            elif u.path == "/inbox":
                coro = api_inbox(limit, int(qs.get("after_id", "0") or 0))
            elif u.path == "/search":
                if not qs.get("q"):
                    return self.send_json(400, {"error": "q required"})
                coro = api_search(qs["q"], limit)
            elif u.path == "/peers":
                if not qs.get("q"):
                    return self.send_json(400, {"error": "q required"})
                coro = api_peers(qs["q"], limit)
            else:
                return self.send_json(404, {"error": "not found"})
            result = asyncio.run_coroutine_threadsafe(coro, loop).result(timeout=60)
            self.send_json(200, result)
        except Exception as exc:  # keep bridge alive on Telegram errors
            self.send_json(502, {"error": type(exc).__name__, "detail": str(exc)[:300]})


async def serve():
    global client, loop
    loop = asyncio.get_running_loop()
    client = make_client()
    await client.connect()
    if not await client.is_user_authorized():
        raise SystemExit("Session not authorized. Run: python3 bridge.py login")
    me = await client.get_me()
    print(f"Authorized as id={me.id} username=@{me.username}", flush=True)
    global SELF_ID, SELF_ROLE
    SELF_ID = me.id
    if not SELF_ROLE:
        SELF_ROLE = TEAM_MEMBERS.get(me.id)
    print(f"Team role={SELF_ROLE} instant_ack={TEAM_INSTANT_ACK}", flush=True)
    global _inbox_event
    _inbox_event = asyncio.Event()
    from telethon import events

    @client.on(events.NewMessage(from_users=OWNER_USERNAME))
    async def _on_owner_msg(event):
        global _inbox_seen_id
        if not event.out:
            _inbox_seen_id = max(_inbox_seen_id, event.id)
            _inbox_cache["at"] = 0.0
            _inbox_event.set()

    @client.on(events.NewMessage())
    async def _on_team_msg(event):
        try:
            chat = await event.get_chat()
            if getattr(chat, "title", None) != TEAM_GROUP_TITLE:
                return
            last = await _team_last_from_message(event.message, chat)
            _team_cache["at"] = _time.monotonic()
            _team_cache["last"] = last
            # Instant ack first-class: do not wait for the agent turn.
            await _team_maybe_ack(event.message, chat)
        except Exception:
            pass
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Bridge listening on 127.0.0.1:{PORT} (localhost only)", flush=True)
    await asyncio.get_event_loop().run_in_executor(None, server.serve_forever)


async def login():
    c = make_client()
    await c.start()  # prompts phone / code / 2FA in THIS terminal only
    me = await c.get_me()
    print(f"Login OK: id={me.id} username=@{me.username}")
    await c.disconnect()


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if cmd == "login":
        asyncio.run(login())
    elif cmd == "serve":
        if not BRIDGE_TOKEN or len(BRIDGE_TOKEN) < 24:
            raise SystemExit("BRIDGE_TOKEN missing/short in .env (min 24 chars)")
        asyncio.run(serve())
    else:
        raise SystemExit("usage: bridge.py [login|serve]")
