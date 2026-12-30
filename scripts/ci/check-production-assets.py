"""Check production asset contracts consumed by the shared frontend server."""
from pathlib import Path
import sys
APP = 'wallet'
ROOT = Path('dist/wallet-front-new/browser')
assert (ROOT/'index.html').is_file(), 'Missing application index'
if APP == 'landing':
    for asset in ['css/consent.min.css','js/modules/kaspa-consent.min.js']:
        assert (ROOT/asset).is_file(), 'Missing shared landing asset: '+asset
    assert any((ROOT/'fonts').iterdir()), 'Missing shared fonts'
else:
    bundles='\n'.join(p.read_text() for p in ROOT.glob('*.js'))
    required = {
        'main':['https://api.kaspa.com','https://wallet.kaspa.com'],
        'wallet':['https://wallet.kaspa.com/js/modules/kaspa-consent.min.js','https://kaspa.com/public-assets/erc20-logo/'],
        'defi':['https://api-defi.kaspa.com','https://kaspa.com/public-assets/erc20-logo/'],
    }[APP]
    for value in required:
        assert value in bundles, 'Missing production bundle setting: '+value
    if APP == 'main':
        source=Path('src/app/core/app.config.ts').read_text()
        assert 'return () => taskScheduler.initialize();' in source
        source=Path('src/app/managers/wallet.manager.ts').read_text()
        method=source.split('public async checkLastWalletConnectionMemory() {',1)[1]
        assert method.lstrip().startswith('const walletType:'), 'Unexpected reconnect guard'
        assert 'checkLastWalletConnectionMemory()' in bundles
        assert 'checkLastWalletConnectionMemory(){return' not in bundles or 'if(!0)return;' not in bundles
    if APP in ('wallet','defi'):
        assert 'https://erc20-logo-dev.s3.eu-central-1.amazonaws.com/' not in bundles, 'Retired DEV logo bucket in production bundle'
        assert 'https://erc20-logo.s3.us-east-1.amazonaws.com/' not in bundles, 'Retired production logo bucket in bundle'
print('Production asset contract verified:',APP)
