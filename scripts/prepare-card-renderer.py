"""Install pinned Twemoji SVG resources once; card rendering stays offline.

Letters use the operating system's fonts. Standard emoji use SVG artwork so
older Windows emoji support does not lose flags or newer Unicode sequences.
"""
import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'astrbot_plugin_longtu_bridge'))
from card_text import emoji_directory

PACKAGES = {
    'api': ('15.0.3', 'BI+4nY1o3NAtsMpSTXW2nNjlpanYZ3ndVhslxmGplahO7fgxqWrtAezBs5Yze7vbT98BVx8krJSpr6qJMgYCWw=='),
    'svg': ('15.0.0', 'ZSPef2B6nBaYnfgdTbAy4jgW95o7pi2xPGwGCU+WMTxo7J6B1lMPTWwSq/wTuiMq+N0khQ90CcvYp1wFoQpo/w=='),
}


def prepare(directory, archives=None):
    directory.mkdir(parents=True, exist_ok=True)
    manifest = directory / 'manifest.json'
    if manifest.exists():
        known = json.loads(manifest.read_text())
        if (set(known.get('files', {})) == {'twemoji.min.js', 'svg.zip', 'LICENSE', 'LICENSE-GRAPHICS'}
            and known.get('packages') == {k: v[0] for k, v in PACKAGES.items()} and all(
            (directory / name).is_file() and hashlib.sha256((directory / name).read_bytes()).hexdigest() == digest
            for name, digest in known['files'].items()
        )):
            return
    with tempfile.TemporaryDirectory(dir=directory) as temporary:
        stage = Path(temporary)
        for name, (version, integrity) in PACKAGES.items():
            if archives:
                data = (archives / (name + '.tgz')).read_bytes()
            else:
                url = f'https://registry.npmjs.org/@twemoji/{name}/-/{name}-{version}.tgz'
                with urllib.request.urlopen(url, timeout=120) as response:
                    data = response.read(32 * 1024 * 1024 + 1)
            if base64.b64encode(hashlib.sha512(data).digest()).decode() != integrity:
                raise ValueError(f'Twemoji {name} integrity check failed')
            with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as package:
                if name == 'api':
                    for source, target in [('dist/twemoji.min.js', 'twemoji.min.js'),
                                           ('LICENSE', 'LICENSE'), ('LICENSE-GRAPHICS', 'LICENSE-GRAPHICS')]:
                        (stage / target).write_bytes(package.extractfile('package/' + source).read())
                else:
                    with zipfile.ZipFile(stage / 'svg.zip', 'w', zipfile.ZIP_DEFLATED) as output:
                        for member in package.getmembers():
                            if member.isfile() and re.fullmatch(r'package/[0-9a-f-]+\.svg', member.name):
                                output.writestr(member.name.removeprefix('package/'), package.extractfile(member).read())
        files = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in stage.iterdir()}
        for name in files:
            os.replace(stage / name, directory / name)
        (stage / 'manifest.json').write_text(json.dumps({'packages': {k: v[0] for k, v in PACKAGES.items()}, 'files': files}))
        os.replace(stage / 'manifest.json', manifest)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=emoji_directory())
    parser.add_argument('--archives', type=Path, help='Offline directory containing the pinned api.tgz and svg.tgz')
    options = parser.parse_args()
    prepare(options.directory, options.archives)
    print(f'Card emoji resources ready: {options.directory}')
