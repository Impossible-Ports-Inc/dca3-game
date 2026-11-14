#!/usr/bin/env python3
"""Independent sanity check of a Dreamcast .cdi: finds the data track, walks its
ISO9660 tree and compares every file with a reference directory.
   verify-cdi.py image.cdi reference_dir [dump_dir]
With dump_dir, every file on the disc is also extracted there.
"""
import hashlib, mmap, os, struct, sys

cdi_path, ref = sys.argv[1], sys.argv[2]
f = open(cdi_path, 'rb')
m = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)

ip = m.find(b'SEGA SEGAKATANA SEGA ENTERPRISES')
assert ip >= 0, 'no IP.BIN found'
# figure out the sector layout from where the primary volume descriptor is
for sec, hdr in ((2336, 8), (2352, 24), (2352, 16), (2048, 0)):
    if m[ip + 16 * sec + 1: ip + 16 * sec + 6] == b'CD001':
        break
else:
    raise SystemExit('could not locate the volume descriptor')
base = ip - hdr
def sector(n):  # n relative to track start
    o = base + n * sec + hdr
    return m[o:o + 2048]
def read(lba, size):
    out = bytearray()
    n = lba
    while len(out) < size:
        out += sector(n); n += 1
    return bytes(out[:size])

print('IP.BIN at 0x%x, sector size %d, header %d' % (ip, sec, hdr))
print('  title   :', m[ip + 0x80: ip + 0x100].decode().strip())
print('  serial  :', m[ip + 0x40: ip + 0x4a].decode().strip(), ' maker:', m[ip + 0x70: ip + 0x80].decode().strip())
print('  boot    :', m[ip + 0x60: ip + 0x70].decode().strip())
pvd = sector(16)
root = pvd[156:190]
root_lba, root_size = struct.unpack_from('<I', root, 2)[0], struct.unpack_from('<I', root, 10)[0]
# multisession image: LBAs are absolute, the track starts at `start`
start = root_lba - 20
for cand in [0] + list(range(root_lba - 64, root_lba - 16)):
    d = sector(root_lba - cand)
    if cand >= 0 and d[0] and struct.unpack_from('<I', d, 2)[0] == root_lba and d[32] == 1 and d[33] == 0:
        start = cand; break
print('  volume  :', pvd[40:72].decode().strip(), ' data track LBA:', start)

def rr_name(rec):
    nl = rec[32]
    su = 33 + nl + (1 - nl % 2)
    name = b''
    while su + 4 <= len(rec):
        sig, ln = rec[su:su + 2], rec[su + 2]
        if ln < 4: break
        if sig == b'NM': name += rec[su + 5: su + ln]
        su += ln
    return name.decode() if name else None

files = {}
def walk(lba, size, prefix):
    data = read(lba - start, size)
    o = 0
    while o < len(data):
        ln = data[o]
        if ln == 0:
            o = (o // 2048 + 1) * 2048; continue
        rec = data[o:o + ln]; o += ln
        nl = rec[32]; ident = rec[33:33 + nl]
        if ident in (b'\x00', b'\x01'): continue
        name = rr_name(rec) or ident.decode().split(';')[0]
        elba, esize = struct.unpack_from('<I', rec, 2)[0], struct.unpack_from('<I', rec, 10)[0]
        if rec[25] & 2: walk(elba, esize, prefix + name + '/')
        else: files[prefix + name] = (elba, esize)
walk(root_lba, root_size, '')

if len(sys.argv) > 3:
    for rel, (lba, size) in files.items():
        out = os.path.join(sys.argv[3], rel)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        open(out, 'wb').write(read(lba - start, size))

def img_entries(dirdata, imgdata):
    out = {}
    for o in range(0, len(dirdata), 32):
        off, size = struct.unpack_from('<II', dirdata, o)
        name = dirdata[o + 8:o + 32].split(b'\0')[0].decode()
        out[name] = imgdata[off * 2048:(off + size) * 2048]
    return out

def compare_img(rel, p):
    """.img archives are packed in directory order, which differs between systems: compare members."""
    d = rel[:-4] + '.dir'
    a = img_entries(read(files[d][0] - start, files[d][1]), read(files[rel][0] - start, files[rel][1]))
    b = img_entries(open(p[:-4] + '.dir', 'rb').read(), open(p, 'rb').read())
    diff = [n for n in sorted(set(a) | set(b)) if a.get(n) != b.get(n)]
    print('  %s: %d members on disc, %d in reference, %d differ %s' % (rel, len(a), len(b), len(diff), diff[:12]))
    return len(diff)

bad = 0
expected = {}
for dp, dn, fn in os.walk(ref):
    for n in fn:
        p = os.path.join(dp, n); expected[os.path.relpath(p, ref)] = p
for rel, p in sorted(expected.items()):
    if rel not in files:
        print('MISSING on disc:', rel); bad += 1; continue
    lba, size = files[rel]
    if hashlib.sha1(read(lba - start, size)).digest() != hashlib.sha1(open(p, 'rb').read()).digest():
        if rel.endswith('.dir') and rel[:-4] + '.img' in files: continue
        if rel.endswith('.img') and rel[:-4] + '.dir' in files:
            if compare_img(rel, p): bad += 1
            continue
        print('DIFFERENT:', rel); bad += 1
extra = sorted(set(files) - set(expected))
print('%d files on disc, %d in reference, %d bad; extra on disc: %s' % (len(files), len(expected), bad, extra))
assert '1ST_READ.BIN' in files
sys.exit(1 if bad else 0)
