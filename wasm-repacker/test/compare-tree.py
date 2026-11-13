#!/usr/bin/env python3
"""Compares the .sha1 list written by test/e2e.mjs with a native repack directory.
   compare-tree.py out.cdi.sha1 ../liberty/repack-data/liberty"""
import hashlib, os, sys
got = {}
for line in open(sys.argv[1]):
    h, rest = line.rstrip('\n').split(' ', 1)
    size, path = rest.split('  ', 1)
    got[path] = (h, int(size))
ref = {}
for dp, dn, fn in os.walk(sys.argv[2]):
    for n in fn:
        p = os.path.join(dp, n)
        ref[os.path.relpath(p, sys.argv[2])] = p
same = 0
for rel in sorted(set(got) | set(ref)):
    if rel not in ref: print('only in wasm  :', rel, got[rel][1])
    elif rel not in got: print('only in native:', rel, os.path.getsize(ref[rel]))
    else:
        data = open(ref[rel], 'rb').read()
        if hashlib.sha1(data).hexdigest() == got[rel][0]: same += 1
        else: print('different     :', rel, 'wasm', got[rel][1], 'native', len(data))
print(same, 'identical files')
