"""Verify DEV bundles match the retained DEV static-host routing contract."""
from pathlib import Path
import re
APP = 'wallet'
ROOT = Path('dist/wallet-front-new/browser')
assert (ROOT / 'index.html').is_file(), 'Missing DEV index'
if APP == 'wallet':
    assert (ROOT / 'index.csr.html').is_file(), 'DEV wallet SPA fallback requires index.csr.html'
if APP == 'landing':
    text = (ROOT / 'index.html').read_text()
    for value in ['https://dev.kaspa.com', 'https://dev-wallet.kaspa.com']:
        assert value in text, 'Missing DEV landing link: ' + value
    for asset in ['css/consent.min.css', 'js/modules/kaspa-consent.min.js']:
        assert (ROOT / asset).is_file(), 'Missing shared DEV asset: ' + asset
    css = (ROOT / 'css/consent.min.css').read_text()
    for match in re.findall(r'url\([\"\']?([^\)\"\']+)', css):
        if match.startswith('../fonts/'):
            assert (ROOT / 'css' / match).is_file(), 'Missing consent font: ' + match
else:
    text = '\n'.join(p.read_text() for p in ROOT.glob('*.js'))
    required = {
        'main': ['https://dev-api.kaspa.com', 'https://dev-wallet.kaspa.com'],
        'wallet': ['dev-wallet.kaspa.com', 'https://dev.kaspa.com/js/modules/kaspa-consent.min.js'],
        'defi': ['https://dev-api.kaspa.com', 'https://dev-api-defi.kaspa.com'],
    }[APP]
    for value in required:
        assert value in text, 'Missing DEV bundle setting: ' + value
print('DEV asset contract verified:', APP)
