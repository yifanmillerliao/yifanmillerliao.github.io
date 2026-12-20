#!/usr/bin/env python3
"""
After every render (post-render in _quarto.yml): every image in _site without
metadata. Only _site is touched, never a source folder.

Each image keeps what draws it and drops the rest: text (a PNG's tEXt, zTXt,
iTXt; a JPEG's comment; an SVG's comments and metadata element), EXIF and XMP, the
time it was written, its physical size (pHYs) and the like. Colour
information is kept only where dropping it would change the colours shown: a
profile or chunk that only says "sRGB" goes, since an untagged image is drawn
as sRGB anyway; any other profile stays. Nothing is decoded or re-encoded:
whole chunks or segments are left out around the image data, which is copied
as it is, so every pixel stays the same. tools/check fails on an image that
still carries any.

  python3 tools/clean_images.py           # what the render runs
"""
import pathlib, re, struct, sys, zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"

# ---------- what counts as colour information worth keeping ---------------
def icc_is_srgb(profile):
    """A profile that describes sRGB, by its description (as Apple's, the
    IEC's and most tools' sRGB profiles name themselves)."""
    head = profile[:4096]
    return b"sRGB" in head or b"s\x00R\x00G\x00B" in head

SRGB_GAMMA = 45455
SRGB_CHRM = (31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000)

# ---------- PNG -------------------------------------------------------------
PNG_SIG = b"\x89PNG\r\n\x1a\n"
PNG_KEEP = {"IHDR", "PLTE", "tRNS", "IDAT", "IEND", "acTL", "fcTL", "fdAT"}   # the image, its transparency, its frames

def png_chunks(b):
    i, out = 8, []
    while i + 8 <= len(b):
        n = struct.unpack(">I", b[i:i + 4])[0]
        out.append((b[i + 4:i + 8].decode("latin1"), b[i + 8:i + 8 + n], b[i:i + 12 + n]))
        i += 12 + n
    return out

def clean_png(b):
    chunks = png_chunks(b)
    kinds = {k for k, _, _ in chunks}
    out, dropped = bytearray(PNG_SIG), []
    for kind, data, raw in chunks:
        keep = kind in PNG_KEEP or kind[0].isupper()          # a critical chunk always stays
        if kind == "iCCP":
            name_end = data.index(b"\0")
            try: keep = not icc_is_srgb(zlib.decompress(data[name_end + 2:]))
            except zlib.error: keep = True
        elif kind == "gAMA":      # only where no sRGB chunk overrides it, and it is not sRGB's own
            keep = "sRGB" not in kinds and "iCCP" not in kinds and struct.unpack(">I", data)[0] != SRGB_GAMMA
        elif kind == "cHRM":
            keep = "sRGB" not in kinds and "iCCP" not in kinds and struct.unpack(">8I", data) != SRGB_CHRM
        elif kind == "cICP":      # primaries 1 and transfer 13 are sRGB
            keep = data[:2] != b"\x01\x0d"
        if keep: out += raw
        else: dropped.append(kind)
    return bytes(out), dropped

# ---------- JPEG ------------------------------------------------------------
def clean_jpeg(b):
    out, i, dropped = bytearray(b[:2]), 2, []
    while i < len(b) - 1 and b[i] == 0xFF:
        m = b[i + 1]
        if m in (0xD9, 0xDA):                     # the image data onwards, as it is
            out += b[i:]; return bytes(out), dropped
        if 0xD0 <= m <= 0xD7 or m == 0x01:
            out += b[i:i + 2]; i += 2; continue
        ln = struct.unpack(">H", b[i + 2:i + 4])[0]
        seg, body = b[i:i + 2 + ln], b[i + 4:i + 2 + ln]
        if m == 0xE0 or m == 0xEE:                # JFIF; Adobe's, which says how to decode the colour
            keep = True
        elif m == 0xE2:                           # a colour profile, unless it is sRGB's
            keep = body[:12] == b"ICC_PROFILE\0" and not icc_is_srgb(body[14:])
        elif 0xE1 <= m <= 0xEF or m == 0xFE:      # EXIF, XMP, IPTC, the rest, and comments
            keep = False
        else:
            keep = True
        if keep: out += seg
        else: dropped.append("APP%d" % (m - 0xE0) if m != 0xFE else "COM")
        i += 2 + ln
    return bytes(out) + b[i:], dropped

# ---------- WebP ------------------------------------------------------------
def clean_webp(b):
    if b[:4] != b"RIFF" or b[8:12] != b"WEBP": return b, []
    i, chunks, dropped = 12, [], []
    while i + 8 <= len(b):
        kind, n = b[i:i + 4].decode("latin1"), struct.unpack("<I", b[i + 4:i + 8])[0]
        chunks.append((kind, b[i:i + 8 + n + (n & 1)])); i += 8 + n + (n & 1)
    kept = []
    for kind, raw in chunks:
        if kind in ("EXIF", "XMP "): dropped.append(kind.strip()); continue
        if kind == "ICCP" and icc_is_srgb(raw[8:]): dropped.append("ICCP"); continue
        kept.append((kind, raw))
    if not dropped: return b, []
    kinds = {k for k, _ in kept}
    body = bytearray()
    for kind, raw in kept:
        if kind == "VP8X":                        # its flags say which chunks follow
            raw = bytearray(raw)
            flags = raw[8] & ~(0x20 | 0x08 | 0x04)
            if "ICCP" in kinds: flags |= 0x20
            raw[8] = flags; raw = bytes(raw)
        body += raw
    return b"RIFF" + struct.pack("<I", 4 + len(body)) + b"WEBP" + bytes(body), dropped

# ---------- SVG and the icon ------------------------------------------------
def clean_svg(b):
    t = b.decode("utf-8")
    new = re.sub(r"<!--.*?-->\s*", "", t, flags=re.S)
    new = re.sub(r"<metadata\b.*?</metadata>\s*|<metadata\b[^>]*/>\s*", "", new, flags=re.S)
    dropped = (["comment"] if "<!--" in t and "<!--" not in new else []) + (["metadata"] if "<metadata" in t else [])
    return new.encode("utf-8"), dropped if new != t else []

def clean_ico(b):
    n = struct.unpack("<H", b[4:6])[0]
    entries, images, dropped = [], [], []
    for k in range(n):
        e = bytearray(b[6 + 16 * k:6 + 16 * (k + 1)]); size, off = struct.unpack("<II", e[8:16])
        img = b[off:off + size]
        if img[:8] == PNG_SIG:
            img, d = clean_png(img); dropped += d
        entries.append(e); images.append(img)
    if not dropped: return b, []
    off, head, data = 6 + 16 * n, bytearray(b[:6]), bytearray()
    for e, img in zip(entries, images):
        e[8:16] = struct.pack("<II", len(img), off + len(data)); head += e; data += img
    return bytes(head + data), dropped

CLEANERS = {".png": clean_png, ".jpg": clean_jpeg, ".jpeg": clean_jpeg, ".webp": clean_webp,
            ".svg": clean_svg, ".ico": clean_ico}


def main():
    if not SITE.is_dir():
        sys.exit("clean_images: no _site")
    changed = 0
    for path in sorted(SITE.rglob("*")):
        clean = CLEANERS.get(path.suffix.lower())
        if not clean or not path.is_file(): continue
        b = path.read_bytes()
        try:
            new, dropped = clean(b)
        except (ValueError, IndexError, struct.error, UnicodeDecodeError) as e:
            print("clean_images: %s left as it is (%s)" % (path.relative_to(SITE), e), file=sys.stderr)
            continue
        if new != b:
            path.write_bytes(new); changed += 1
            print("clean_images: %s: %s" % (path.relative_to(SITE), ", ".join(dict.fromkeys(dropped))), file=sys.stderr)
    print("clean_images: %d image(s) changed" % changed, file=sys.stderr)


if __name__ == "__main__":
    main()
