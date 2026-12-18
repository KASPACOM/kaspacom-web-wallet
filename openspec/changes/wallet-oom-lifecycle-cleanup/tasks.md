## 1. Regression coverage

- [x] 1.1 Add event-isolation, partial-init and repeated-disposal mempool tests.
- [x] 1.2 Add wallet delayed-start/stop, restart, failure-cleanup and chain-disposal tests.
- [x] 1.3 Add RPC callback replacement and wallet owner transition tests.

## 2. Lifecycle implementation

- [x] 2.1 Balance mempool and connection callback registrations; clean failed SDK initialization.
- [x] 2.2 Serialize AppWallet monitoring and introduce permanent disposal.
- [x] 2.3 Dispose discarded wallet objects and handle background transition errors.

## 3. Review follow-up

- [x] 3.1 Cancel permanently disposed readiness/action waiters and preserve dispatched outcomes.
- [x] 3.2 Add logout/readiness cancellation, same-ID replacement and in-flight completion regressions.
- [x] 3.3 Isolate reveal PSKT service test dependencies and update RPC lifecycle mock methods.

- [x] 3.4 Preserve finishing-owner reconnect and defer same-ID replacement monitoring until unsubscribe.
- [x] 3.5 Cover cleared-UI reconnect retirement, logout mid-init and connected replacement handoff.

## 4. Verification and delivery

- [x] 4.1 Run focused tests and inspect scoped diff.
- [x] 4.2 Run production build and complete headless tests.
- [ ] 4.3 Independent review and one PR to develop with gate evidence.
