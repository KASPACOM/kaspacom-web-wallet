## ADDED Requirements

### Requirement: Balanced RPC listener ownership
The wallet SHALL register and remove the same event/callback pair and SHALL release listeners on failed initialization and repeated teardown.

#### Scenario: Event isolation and repeated lifecycle
- **WHEN** unrelated RPC events occur and mempool managers are repeatedly initialized and disposed
- **THEN** unrelated events do not fetch mempool entries and no manager listener remains after disposal

#### Scenario: Partial initialization failure
- **WHEN** initialization fails after listener or processor creation
- **THEN** acquired resources are cleaned and the initialization failure remains observable

### Requirement: Ordered monitoring transitions
The wallet SHALL serialize monitoring changes and SHALL prevent a late start from publishing resources after a stop request.

#### Scenario: Stop during delayed initialization
- **WHEN** stop is requested before an asynchronous manager initialization resolves
- **THEN** the late manager is disposed and the wallet remains stopped

#### Scenario: Reconnect and wallet switch
- **WHEN** disconnect/reconnect overlaps wallet selection
- **THEN** each wanted wallet has at most one active manager pair and obsolete wallets settle stopped

### Requirement: Permanent wallet disposal
Discarded wallets SHALL unsubscribe from chain changes, while temporarily stopped wallets SHALL remain reusable.

#### Scenario: Remove or reload wallet objects
- **WHEN** wallet objects are removed, replaced, reset, or logged out
- **THEN** their monitoring resources and chain subscriptions are disposed before ownership is discarded

### Requirement: Connection callback replacement
The connection manager SHALL detach its disconnect callback from replaced RPC clients without removing another owner's SDK listeners.

#### Scenario: Replace RPC repeatedly
- **WHEN** a new RPC is selected or the connection manager is destroyed
- **THEN** its prior disconnect callback is removed exactly once and only the current RPC may trigger reconnect handling

### Requirement: Permanent disposal cancels unstarted wallet actions
Closing a wallet SHALL reject pending readiness and not-yet-executed callers, release their watchdogs and runner ownership, and allow a replacement wallet with the same ID to process its own actions. Reusable stop SHALL NOT cancel the wallet lifetime.

#### Scenario: Logout while readiness is pending
- **WHEN** logout disposes an owner whose action queue is awaiting readiness
- **THEN** callers settle with disposal cancellation, no queued action executes, and the runner and warning interval are released

#### Scenario: Dispose during pre-execution connection or validation
- **WHEN** disposal occurs before the network action executor is invoked
- **THEN** its caller is canceled and the executor is never invoked after disposal

#### Scenario: Dispose after execution has started
- **WHEN** disposal occurs while the network action executor is already running
- **THEN** queued actions are canceled but dispatched work keeps its actual result/error and retains monitoring resources until it settles

### Requirement: Finishing ownership survives UI reset and reconnect
A dispatched owner's monitoring reservation SHALL survive UI/storage reference reset until its actual executor and cleanup complete. Only a genuinely executing disposed owner SHALL be allowed to reconnect, and a same-ID replacement SHALL NOT subscribe before the old owner's unsubscribe.

#### Scenario: Reconnect after logout request
- **WHEN** a dispatched action awaits genuine readiness and its RPC disconnects after logout clears UI ownership
- **THEN** the exact finishing owner rebuilds monitoring, receives its actual result, and releases effects, managers and owner references without later resurrection

#### Scenario: Logout during reconnect initialization
- **WHEN** logout is requested while a dispatched owner's required reconnect initialization is pending
- **THEN** that initialization remains valid and final disposal waits outside the lifecycle queue until the actual action finishes

#### Scenario: Same-ID selection while old owner is finishing
- **WHEN** a replacement owner is selected and queues work while the old same-ID owner is still executing
- **THEN** the old owner can reconnect without blocking on the replacement, only one monitoring pair owns that address at a time, and the replacement starts after old-owner cleanup
