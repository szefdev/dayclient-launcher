#!/usr/bin/env python3
"""Wkłada mod z banerami do pliku DayClienta, żeby banery widzieli też gracze bez launchera.

Użycie: python3 scripts/add-banners.py <folder na gotowy plik>
"""
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NESTED = 'META-INF/jars/dayclient-banners.jar'


def main(out_dir):
    jars = list((ROOT / 'resources/mods').glob('*.jar'))
    if len(jars) != 1:
        sys.exit('W resources/mods musi być dokładnie jeden plik .jar')
    out = Path(out_dir) / jars[0].name
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(jars[0]) as source, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as target:
        for item in source.infolist():
            if item.filename == NESTED:
                continue
            data = source.read(item)
            if item.filename == 'fabric.mod.json':
                meta = json.loads(data)
                others = [j for j in meta.get('jars', []) if j['file'] != NESTED]
                meta['jars'] = [*others, {'file': NESTED}]
                data = json.dumps(meta, ensure_ascii=False, indent=2).encode()
            target.writestr(item, data)
        target.write(ROOT / 'resources/banners/dayclient-banners.jar', NESTED, zipfile.ZIP_STORED)
    print(out)


main(sys.argv[1])
