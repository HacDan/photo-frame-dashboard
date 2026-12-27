#!/usr/bin/env python3
"""Split a raw image into Android sparse pieces (each <= max_bytes), like `fastboot -S`.
Each piece covers the whole image: DONT_CARE for regions owned by other pieces.
Zero-filled 4K blocks are emitted as FILL chunks; others as RAW.
usage: mksparse.py raw.img out_prefix [max_bytes=33554432]"""
import os, struct, sys
BLK = 4096
MAGIC, MAJ, MIN, FHDR, CHDR = 0xED26FF3A, 1, 0, 28, 12
RAW, FILL, DONT_CARE = 0xCAC1, 0xCAC2, 0xCAC3
READ_CHUNK = 4 << 20
ZERO_BLOCK = b'\0' * BLK

FORCE_RAW = False

def runs(f, total_blks):
    """Yield (kind, start_blk, nblks) while reading the file in chunks; kind is 'raw' or 'zero'."""
    if FORCE_RAW:
        if total_blks: yield ('raw', 0, total_blks)
        return
    kind, start, pos = None, 0, 0
    remaining = total_blks * BLK
    while remaining:
        buf = f.read(min(READ_CHUNK, remaining))
        assert buf and len(buf) % BLK == 0, "image size must be a multiple of 4096"
        remaining -= len(buf)
        nblk = len(buf) // BLK
        if buf.count(0) == len(buf):
            if kind != 'zero':
                if kind is not None: yield (kind, start, pos - start)
                kind, start = 'zero', pos
            pos += nblk
            continue
        for i in range(nblk):
            k = 'zero' if buf[i*BLK:(i+1)*BLK] == ZERO_BLOCK else 'raw'
            if k != kind:
                if kind is not None: yield (kind, start, pos - start)
                kind, start = k, pos
            pos += 1
    if kind is not None: yield (kind, start, pos - start)

def write_piece(path, src, total_blks, chunks, maxb):
    size = FHDR
    for kind, _start, n in chunks:
        if kind == 'dc': size += CHDR
        elif kind == 'zero': size += CHDR + 4
        else: size += CHDR + n * BLK
    assert size <= maxb, (size, maxb)
    with open(path, 'wb') as out:
        out.write(struct.pack('<IHHHHIIII', MAGIC, MAJ, MIN, FHDR, CHDR, BLK, total_blks, len(chunks), 0))
        for kind, start, n in chunks:
            if kind == 'dc':
                out.write(struct.pack('<HHII', DONT_CARE, 0, n, CHDR))
            elif kind == 'zero':
                out.write(struct.pack('<HHII', FILL, 0, n, CHDR + 4) + b'\0\0\0\0')
            else:
                out.write(struct.pack('<HHII', RAW, 0, n, CHDR + n * BLK))
                src.seek(start * BLK)
                remaining = n * BLK
                while remaining:
                    buf = src.read(min(remaining, 1 << 20))
                    assert buf
                    out.write(buf)
                    remaining -= len(buf)

def main(src, prefix, maxb=32*1024*1024):
    assert os.path.getsize(src) % BLK == 0, "image size must be a multiple of 4096"
    total = os.path.getsize(src) // BLK
    budget = maxb - FHDR - 64  # leave room for trailing DONT_CARE
    count = 0
    cur, cur_size = [], FHDR
    def flush(end_blk):
        nonlocal cur, cur_size, count
        if cur:
            if end_blk < total: cur.append(('dc', end_blk, total - end_blk))
            write_piece(f'{prefix}.{count:03d}.simg', payload, total, cur, maxb)
            count += 1
            cur, cur_size = [], FHDR
    # runs() reads the scan handle sequentially; write_piece() seeks its own handle for the
    # RAW bytes, so the two positions never interfere.
    with open(src, 'rb') as f, open(src, 'rb') as payload:
        for kind, start, n in runs(f, total):
            while n:
                if not cur and start > 0: cur.append(('dc', 0, start)); cur_size += CHDR
                if kind == 'zero':
                    cur.append(('zero', start, n)); cur_size += CHDR + 4; start += n; n = 0
                else:
                    room = (budget - cur_size - CHDR) // BLK
                    if room <= 0: flush(start); continue
                    take = min(n, room)
                    cur.append(('raw', start, take))
                    cur_size += CHDR + take*BLK; start += take; n -= take
                    if n: flush(start)
        flush(total)
    for k in range(count):
        assert os.path.getsize(f'{prefix}.{k:03d}.simg') <= maxb
    print(f'{count} piece(s), total_blks={total}')

def unsparse_check(prefix, n, size):
    """Re-apply pieces onto a zero buffer (simulating flash) and return bytes."""
    out = bytearray(size)
    for k in range(n):
        p = open(f'{prefix}.{k:03d}.simg', 'rb').read()
        magic, _, _, fh, ch, bs, tb, tc, _ = struct.unpack('<IHHHHIIII', p[:28]); off = fh; blk = 0
        assert magic == MAGIC
        for _ in range(tc):
            t, _, n_, tot = struct.unpack('<HHII', p[off:off+12]); d = p[off+12:off+tot]
            if t == RAW: out[blk*bs:(blk+n_)*bs] = d
            elif t == FILL: out[blk*bs:(blk+n_)*bs] = d[:4] * (n_*bs//4)
            blk += n_; off += tot
        assert blk == tb, (blk, tb)
    return bytes(out)

if __name__ == '__main__':
    FORCE_RAW = os.environ.get('FORCE_RAW') == '1'
    main(sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 32*1024*1024)
