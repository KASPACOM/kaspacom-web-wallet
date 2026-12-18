## Why

Wallet RPC and signal callbacks have mismatched ownership and asynchronous starts can outlive stops. Cleaning these defects mitigates OOM risk, but Sentry WALLET-6Q has no allocation profile and does not establish that these defects caused its two synthetic OOM events.

## What Changes

- Match mempool event registration/removal and clean partial initialization.
- Detach the connection-manager disconnect callback when its RPC is replaced.
- Serialize wallet monitoring transitions with invalidation of late starts.
- Permanently dispose discarded wallets and their chain subscriptions while preserving reusable stop/reconnect.
- Add offline lifecycle regression tests.

## Capabilities

### New Capabilities
- `wallet-monitoring-lifecycle`: Scoped ownership and teardown of wallet monitoring resources.

### Modified Capabilities
None. No existing project-level specs are present.

## Impact

AppWallet, wallet ownership/action services, mempool/UTXO initialization, and RPC connection ownership. No dependency, WASM, transaction, or telemetry changes. One PR targeting develop, no deployment.
