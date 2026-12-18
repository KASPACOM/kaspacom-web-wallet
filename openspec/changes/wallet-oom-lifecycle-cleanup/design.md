## Context

The checked-in SDK declares event-specific add/remove APIs and GC finalizers. A missing explicit free is not proof of a leak. The mempool callback currently registers globally but removes by event. Wallet objects subscribe to the application chain signal without an unsubscribe owner. Monitoring starts and stops await SDK operations and can interleave.

## Goals / Non-Goals

**Goals:** Balanced event ownership, cleanup on partial init, one monitoring transition per wallet at a time, no publication after a stop request, and permanent disposal at wallet discard boundaries.

**Non-Goals:** Prove WALLET-6Q allocation causality; upgrade or explicitly free shared SDK objects; redesign transaction queues; filter Sentry; change wallet UI or instrument new telemetry.

## Decisions

- Register `utxos-changed` explicitly. Make initialization and teardown idempotent and wait for pending initialization before unsubscribing. Suppress stale refresh publication. Do not rely on undocumented wildcard retention semantics.
- RpcService owns the single connection-manager disconnect callback and removes it before replacing the RPC. Do not remove all SDK listeners because processors can still own the old client.
- Serialize AppWallet monitoring operations with a promise queue and invalidate starts synchronously on stop/dispose. Keep original errors observable while allowing subsequent cleanup transitions. Dispose every successfully created manager even when a sibling fails.
- Own Angular signal effects directly and destroy them on subscription teardown. Angular toObservable keeps its internal effect until injector destruction even after RxJS unsubscribe.
- Store the chain subscription separately. Reusable stop preserves it; permanent dispose unsubscribes immediately and ignores in-flight L2 results.
- Wire permanent disposal to remove/delete/reload/reset/logout, awaiting cleanup before replacing owned objects. Synchronous selection uses a monitored transition queue and checks current object identity before starting the selected wallet. Existing async action/reconnect callbacks observe errors explicitly.

- Guard asynchronous reloads with an ownership generation so logout/reset/new reload invalidates stale loaders before they can construct or publish replacement owners.
- Preserve AppWallet object identity during rename notifications. Deep-cloning a live resource owner duplicates references to SDK wrappers and subscription state; notify the signal without cloning its owner.

### Permanent-disposal cancellation

- Permanent disposal aborts a wallet lifetime signal. Normal readiness rejects `WalletDisposedError`; its underlying gates are released unless a dispatched action still needs them. A dispatched commit/reveal action explicitly awaits genuine monitoring readiness until its actual executor settles. Reusable stop/reconnect does not abort lifetime or falsely indicate readiness.
- Queued action entries bind their exact AppWallet owner and remove their abort listeners when their promises settle. Closing an owner rejects its not-yet-executed callers, including actions still waiting for connection or validation, and clears the readiness watchdog and runner state.
- The execution boundary is the call to the network action executor. After this boundary, cancellation must not claim an already submitted transaction was canceled. The action keeps its actual result/error, permanent teardown waits until the runner releases active ownership, and L1 monitoring remains available until then.
- Connection waits accept an optional lifetime signal: cancel only that waiter, stop its retry loop, and leave the shared RPC connection intact. Pre-execution validation also races caller cancellation and guards its late callback before dispatch.
- Same-ID replacement owners cannot inherit an old action queue. A finishing runner starts any remaining replacement-owner work only after old-owner cleanup, without an idle/stop dependency cycle.

### Finishing-owner reconnect and handoff

- Retain one exact action-monitoring owner per running wallet ID in WalletService, independent of UI/storage refs. WalletActionService includes these bounded owners in connection-status handling, and releases the reservation in runner finalization after old subscriptions are cleaned.
- Connected monitoring updates skip a selected same-ID replacement while another owner holds its reservation. This skip does not block the global transition queue needed by the finishing owner's reconnect. Release initializes the selected replacement after the old owner's unsubscribe, before processing its queued actions.
- Permanent disposal waits for the active runner outside the lifecycle queue. Only a genuinely executing disposed owner may rebuild monitoring; a queued-only owner stays canceled. Preserve a required reconnect initialization's generation when disposal is requested during execution, then invalidate and tear down at actual completion.
- Validate owner-reference retirement, destroyed signal bridges, no post-finish resurrection, logout during reconnect initialization, and one live manager pair throughout same-ID handoff using controlled offline managers and connection signals.

## Risks / Trade-offs

- SDK operations can be slow: transitions wait for initialization/cleanup instead of racing and orphaning managers.
- RPC replacement can precede wallet teardown: detach only our disconnect callback and do not free the RPC or strip other listeners.
- Cleanup failure: attempt sibling teardown and surface the error; a failed network unsubscribe cannot be guaranteed to reach the server.
- Browser memory impact remains unmeasured: validate lifecycle regressions offline and describe this as risk mitigation, not a proven incident root-cause repair.
