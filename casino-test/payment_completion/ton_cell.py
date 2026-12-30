"""TON comment cell encoding (client-side payload for TON Connect).

A text comment in TON is a cell whose bits are: 32-bit zero opcode
(0x00000000) followed by the UTF-8 comment bytes, chained through refs
(snake format) when it does not fit one cell (1023 bits max). TON Connect
sendTransaction expects that cell serialized as a Bag of Cells (BoC),
base64-encoded, in the message "payload" field — the same bytes
ton-core's beginCell().storeUint(0,32).storeStringTail(comment).endCell()
.toBoc() produces.

Implemented in pure Python (stdlib only) so the test stack needs no SDK:
- cell descriptors d1/d2, data padded with the augmentation bit when the
  bit length is not byte-aligned (ours always is, except none),
- BoC header: magic b5ee9c72, has_crc32c=1, size_bytes=1, off_bytes=1,
  cell/root/absent counts, total cell size, root index, cells in
  topological order, CRC32C (Castagnoli) little-endian trailer.
Decoding helper is included so tests round-trip and verify the comment.
"""
import base64

_MAX_BITS = 1023
# First cell also carries the 4-byte opcode.
_FIRST_CHUNK = (_MAX_BITS // 8) - 4   # 123 bytes
_NEXT_CHUNK = _MAX_BITS // 8          # 127 bytes

# CRC32C (Castagnoli, reflected poly 0x82F63B78)
_CRC_TABLE = []
for _i in range(256):
    _c = _i
    for _ in range(8):
        _c = (_c >> 1) ^ (0x82F63B78 if _c & 1 else 0)
    _CRC_TABLE.append(_c)


def crc32c(data, crc=0):
    crc ^= 0xFFFFFFFF
    for byte in data:
        crc = _CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >> 8)
    return crc ^ 0xFFFFFFFF


class _Cell:
    __slots__ = ("data", "refs")

    def __init__(self, data, refs=()):
        self.data = data          # bytes, byte-aligned bits only
        self.refs = list(refs)

    def descriptor(self):
        d1 = len(self.refs)                    # ordinary, level 0
        d2 = 2 * len(self.data)                # full bytes
        return bytes([d1, d2]) + self.data


def comment_cell(comment):
    """Build the (possibly chained) comment cell for a text comment."""
    raw = comment.encode("utf-8")
    chunks = [raw[:_FIRST_CHUNK]]
    rest = raw[_FIRST_CHUNK:]
    while rest:
        chunks.append(rest[:_NEXT_CHUNK])
        rest = rest[_NEXT_CHUNK:]
    cell = None
    for index in range(len(chunks) - 1, -1, -1):
        if index == 0:
            data = b"\x00\x00\x00\x00" + chunks[0]
        else:
            data = chunks[index]
        cell = _Cell(data, [cell] if cell is not None else [])
    return cell


def _flatten(root):
    """Cells in topological order (root first), dedup by identity."""
    order, seen = [], set()

    def visit(cell):
        if id(cell) in seen:
            return
        seen.add(id(cell))
        order.append(cell)
        for ref in cell.refs:
            visit(ref)

    visit(root)
    return order


def cell_to_boc(root):
    cells = _flatten(root)
    index = {id(cell): i for i, cell in enumerate(cells)}
    size_bytes = max(1, (len(cells).bit_length() + 7) // 8)
    body = b""
    for cell in cells:
        body += cell.descriptor()
        for ref in cell.refs:
            body += index[id(ref)].to_bytes(size_bytes, "big")
    off_bytes = max(1, (len(body).bit_length() + 7) // 8)
    header = (bytes.fromhex("b5ee9c72")
              + bytes([0x40 | size_bytes])   # has_crc32c + size_bytes
              + bytes([off_bytes])
              + len(cells).to_bytes(size_bytes, "big")
              + (1).to_bytes(size_bytes, "big")     # roots
              + (0).to_bytes(size_bytes, "big")     # absent
              + len(body).to_bytes(off_bytes, "big")
              + (0).to_bytes(size_bytes, "big"))    # root index
    boc = header + body
    return boc + crc32c(boc).to_bytes(4, "little")


def comment_payload_b64(comment):
    """Base64 BoC payload for TON Connect sendTransaction messages."""
    return base64.b64encode(cell_to_boc(comment_cell(comment))).decode()


def decode_comment_boc(boc):
    """Verify + decode a comment BoC produced above (tests/review)."""
    if len(boc) < 11 or boc[:4] != bytes.fromhex("b5ee9c72"):
        raise ValueError("bad_boc_magic")
    if crc32c(boc[:-4]) != int.from_bytes(boc[-4:], "little"):
        raise ValueError("bad_boc_crc32c")
    flags, off_bytes = boc[4], boc[5]
    size_bytes = flags & 0x07
    if not (flags & 0x40) or size_bytes == 0 or off_bytes == 0:
        raise ValueError("unsupported_boc_header")
    pos = 6
    def take(n):
        nonlocal pos
        value = int.from_bytes(boc[pos:pos + n], "big")
        pos += n
        return value
    cells_n, roots_n, absent_n = take(size_bytes), take(size_bytes), \
        take(size_bytes)
    total = take(off_bytes)
    root_index = take(size_bytes)
    if roots_n != 1 or absent_n != 0:
        raise ValueError("unsupported_boc_header")
    header_len = pos
    cells = []
    for _ in range(cells_n):
        d1, d2 = boc[pos], boc[pos + 1]
        pos += 2
        if d2 % 2:
            raise ValueError("non_aligned_cell_unsupported")
        data = boc[pos:pos + d2 // 2]
        pos += d2 // 2
        refs = []
        for _ in range(d1 & 0x07):
            refs.append(int.from_bytes(boc[pos:pos + size_bytes], "big"))
            pos += size_bytes
        cells.append((data, refs))
    if pos != header_len + total:
        raise ValueError("boc_size_mismatch")
    out, cell_index, first = b"", root_index, True
    while True:
        data, refs = cells[cell_index]
        if first:
            if data[:4] != b"\x00\x00\x00\x00":
                raise ValueError("comment_opcode_missing")
            data = data[4:]
            first = False
        out += data
        if not refs:
            break
        cell_index = refs[0]
    return out.decode("utf-8")
