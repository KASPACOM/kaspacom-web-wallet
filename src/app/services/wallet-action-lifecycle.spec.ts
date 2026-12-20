import { EnvironmentInjector, signal } from '@angular/core';
import {
  fakeAsync,
  flushMicrotasks,
  TestBed,
  tick,
} from '@angular/core/testing';
import { Router } from '@angular/router';
import init from '../../../public/kaspa/kaspa';
import { AppWallet, WalletDisposedError } from '../classes/AppWallet';
import { RpcConnectionStatus } from '../types/kaspa-network/rpc-connection-status.enum';
import { WalletAction, WalletActionType } from '../types/wallet-action';
import { EIP1193RequestType } from '@kaspacom/wallet-messages';
import { WalletActionResultWithError } from '../types/wallet-action-result';
import { WalletActionService } from './wallet-action.service';
import { WalletService } from './wallet.service';
import { PasswordManagerService } from './password-manager.service';
import { KaspaNetworkActionsService } from './kaspa-netwrok-services/kaspa-network-actions.service';
import { KaspaWalletMnemonicActionsService } from './kaspa-netwrok-services/kaspa-wallet-mnemonic-actions.service';
import { KaspaNetworkConnectionManagerService } from './kaspa-netwrok-services/kaspa-network-connection-manager.service';
import { KaspaL1NetworkService } from './kaspa-netwrok-services/kaspa-l1-network.service';
import { KasplexKrc20Service } from './kasplex-api/kasplex-api.service';
import { UtilsHelper } from './utils.service';
import { EthereumWalletChainManager } from './etherium-services/etherium-wallet-chain.manager';
import { EthereumHandleActionRequestService } from './etherium-services/etherium-handle-action-request.service';
import { Krc20WalletActionService } from './protocols/krc20/krc20-wallet-actions.service';
import { BaseProtocolClassesService } from './protocols/base-protocol-classes.service';
import { ApprovalFlowService } from '../v2/services/approval-flow.service';
import { MonitorService } from './monitor.service';

describe('Wallet action permanent-disposal cancellation', () => {
  const disconnected = signal(RpcConnectionStatus.DISCONNECTED);
  const action: WalletAction = {
    type: WalletActionType.COMPOUND_UTXOS,
    data: {},
  };
  let service: WalletActionService;
  let wallets: WalletService;
  let wallet: AppWallet;
  let network: ReturnType<typeof networkFixture>;

  function monitoringFixture() {
    const mempool = signal({ sending: [], receiving: [] });
    const balance = signal({
      mature: 1n,
      outgoing: 0n,
      pending: 0n,
      matureUtxoCount: 1,
      pendingUtxoCount: 0,
      stasisUtxoCount: 0,
    });
    const readMempool = jasmine
      .createSpy('readMempool')
      .and.callFake(() => mempool());
    const readBalance = jasmine
      .createSpy('readBalance')
      .and.callFake(() => balance());
    const manager = {
      disposed: false,
      mempool,
      balance,
      readMempool,
      readBalance,
      dispose: jasmine.createSpy('dispose').and.callFake(async () => {
        manager.disposed = true;
      }),
      getWalletMempoolTransactionsSignal: () => readMempool,
      getUtxoBalanceStateSignal: () => readBalance,
      refreshMempoolTransactionsInBackground: jasmine.createSpy(),
    };
    return manager;
  }
  function flushMonitoring() {
    TestBed.tick();
    flushMicrotasks();
    TestBed.tick();
    flushMicrotasks();
  }

  function networkFixture() {
    const mempools: ReturnType<typeof monitoringFixture>[] = [];
    const processors: ReturnType<typeof monitoringFixture>[] = [];
    return {
      mempools,
      processors,
      initMempoolTransactionManager: jasmine
        .createSpy('initMempool')
        .and.callFake(async () => {
          const manager = monitoringFixture();
          mempools.push(manager);
          return manager;
        }),
      initUtxoProcessorManager: jasmine
        .createSpy('initProcessor')
        .and.callFake(async () => {
          const manager = monitoringFixture();
          processors.push(manager);
          return manager;
        }),
      getConnectionStatusSignal: () => disconnected,
      convertPrivateKeyToAddress: () => 'kaspatest:fixture',
      getWalletBalanceAndUtxos: jasmine.createSpy().and.resolveTo(undefined),
      connectAndDo: jasmine
        .createSpy()
        .and.callFake(async (run: () => Promise<unknown>) => run()),
      doWalletAction: jasmine
        .createSpy('execute')
        .and.resolveTo({ success: true }),
    };
  }
  function createWallet() {
    return new AppWallet(
      { id: 1, name: 'fixture', privateKey: '0'.repeat(63) + '1' },
      false,
      undefined,
      TestBed.inject(EnvironmentInjector),
    );
  }
  function own(selected: AppWallet) {
    (wallets as any).allWalletsSignal.set([selected]);
    wallets.selectCurrentWallet(selected.getIdWithAccount());
  }
  function enqueue(): Promise<WalletActionResultWithError> {
    return (service as any).doWalletAction(action, async () => undefined);
  }
  function ready(selected: AppWallet) {
    // Controlled monitoring readiness, without connecting to a network.
    (selected as any).mempoolTransactionsManagerPendingResolve();
    (selected as any).utxoProcessorManagerPendingUtxoResolve();
  }

  beforeAll(async () => {
    await init({ module_or_path: '/kaspa/kaspa_bg.wasm' });
  });
  beforeEach(async () => {
    disconnected.set(RpcConnectionStatus.DISCONNECTED);
    network = networkFixture();
    TestBed.configureTestingModule({
      providers: [
        { provide: KaspaNetworkActionsService, useValue: network },
        { provide: KaspaWalletMnemonicActionsService, useValue: {} },
        {
          provide: KaspaNetworkConnectionManagerService,
          useValue: { getConnectionStatusSignal: () => disconnected },
        },
        { provide: KaspaL1NetworkService, useValue: {} },
        {
          provide: EthereumWalletChainManager,
          useValue: { getCurrentChainSignal: () => signal(undefined) },
        },
        {
          provide: PasswordManagerService,
          useValue: { clearPassword: () => undefined },
        },
        { provide: KasplexKrc20Service, useValue: {} },
        { provide: UtilsHelper, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: Krc20WalletActionService, useValue: {} },
        { provide: BaseProtocolClassesService, useValue: {} },
        {
          provide: EthereumHandleActionRequestService,
          useValue: {
            isKasAction: jasmine.createSpy().and.returnValue(false),
            doEIP1193ProviderRequest: jasmine
              .createSpy()
              .and.resolveTo({ success: true }),
          },
        },
        { provide: ApprovalFlowService, useValue: {} },
        { provide: MonitorService, useValue: {} },
      ],
    });
    wallets = TestBed.inject(WalletService);
    service = TestBed.inject(WalletActionService);
    spyOn(service, 'validateAction').and.resolveTo({ isValidated: true });
    wallet = createWallet();
    own(wallet);
    TestBed.tick();
    await wallet.stopListiningToWalletActions();
  });

  it('logout cancels pending and queued callers, releases the watchdog/runner, and allows same-ID login', fakeAsync(() => {
    const warnings = spyOn(console, 'warn');
    const clearWatchdog = spyOn(window, 'clearInterval').and.callThrough();
    const registerListener = spyOn(
      wallet.getDisposalSignal(),
      'addEventListener',
    ).and.callThrough();
    const releaseListener = spyOn(
      wallet.getDisposalSignal(),
      'removeEventListener',
    ).and.callThrough();
    const canceled: unknown[] = [];
    void enqueue().catch((error) => canceled.push(error));
    void enqueue().catch((error) => canceled.push(error));
    flushMicrotasks();
    expect(
      service.getActiveWalletActionProcessors()()[wallet.getIdWithAccount()],
    ).toBeTrue();
    let loggedOut = false;
    void wallets.logout().then(() => (loggedOut = true));
    flushMicrotasks();
    expect(loggedOut).toBeTrue();
    expect(canceled.length).toBe(2);
    expect(
      canceled.every((error) => error instanceof WalletDisposedError),
    ).toBeTrue();
    expect(network.doWalletAction).not.toHaveBeenCalled();
    expect(
      service.getActiveWalletActionProcessors()()[wallet.getIdWithAccount()],
    ).toBeFalse();
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
    expect(clearWatchdog).toHaveBeenCalled();
    // Two queued cancellation listeners plus the currently waiting readiness listener.
    expect(registerListener).toHaveBeenCalledTimes(3);
    for (const registration of registerListener.calls.allArgs()) {
      expect(releaseListener).toHaveBeenCalledWith('abort', registration[1]);
    }
    tick(30_000);
    expect(warnings).not.toHaveBeenCalled();

    const replacement = createWallet();
    own(replacement);
    ready(replacement);
    let completed = false;
    void enqueue().then((result) => (completed = result.success));
    flushMicrotasks();
    expect(completed).toBeTrue();
    expect(network.doWalletAction).toHaveBeenCalledTimes(1);
    expect(network.doWalletAction.calls.mostRecent().args[1]).toBe(replacement);
    void wallets.logout();
    flushMicrotasks();
  }));

  it('does not execute after disposal while connect/validation is still pending', fakeAsync(() => {
    ready(wallet);
    let connected!: () => void;
    network.connectAndDo.and.callFake(async (run: () => Promise<unknown>) => {
      await new Promise<void>((resolve) => (connected = resolve));
      return run();
    });
    let canceled: unknown;
    void enqueue().catch((error) => (canceled = error));
    flushMicrotasks();
    let loggedOut = false;
    void wallets.logout().then(() => (loggedOut = true));
    flushMicrotasks();
    expect(canceled).toEqual(jasmine.any(WalletDisposedError));
    expect(loggedOut).toBeTrue();
    expect(
      service.getActiveWalletActionProcessors()()[wallet.getIdWithAccount()],
    ).toBeFalse();
    connected();
    flushMicrotasks();
    expect(network.doWalletAction).not.toHaveBeenCalled();
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
  }));

  it('does not execute after disposal during asynchronous validation', fakeAsync(() => {
    ready(wallet);
    let validated!: () => void;
    (service.validateAction as jasmine.Spy).and.returnValue(
      new Promise((resolve) => {
        validated = () => resolve({ isValidated: true });
      }),
    );
    let canceled: unknown;
    void enqueue().catch((error) => (canceled = error));
    flushMicrotasks();
    void wallets.logout();
    flushMicrotasks();
    expect(canceled).toEqual(jasmine.any(WalletDisposedError));
    expect(
      service.getActiveWalletActionProcessors()()[wallet.getIdWithAccount()],
    ).toBeFalse();
    validated();
    flushMicrotasks();
    expect(network.doWalletAction).not.toHaveBeenCalled();
  }));

  it('lets dispatched work settle with its actual result before teardown and cancels only queued work', fakeAsync(() => {
    ready(wallet);
    const mempool = {
      dispose: jasmine.createSpy('mempoolDispose').and.resolveTo(),
    };
    const utxo = { dispose: jasmine.createSpy('utxoDispose').and.resolveTo() };
    (wallet as any).mempoolTransactionsManager = mempool;
    (wallet as any).utxoProcessorManager = utxo;
    let finishExecution!: (result: WalletActionResultWithError) => void;
    network.doWalletAction.and.returnValue(
      new Promise((resolve) => (finishExecution = resolve)),
    );
    let outcome: WalletActionResultWithError | undefined;
    let queuedCancellation: unknown;
    void enqueue().then((result) => (outcome = result));
    void enqueue().catch((error) => (queuedCancellation = error));
    flushMicrotasks();
    expect(network.doWalletAction).toHaveBeenCalledTimes(1);
    let loggedOut = false;
    void wallets.logout().then(() => (loggedOut = true));
    flushMicrotasks();
    expect(queuedCancellation).toEqual(jasmine.any(WalletDisposedError));
    expect(outcome).toBeUndefined();
    expect(loggedOut).toBeFalse();
    expect(mempool.dispose).not.toHaveBeenCalled();
    expect(utxo.dispose).not.toHaveBeenCalled();
    const actualResult = { success: true };
    finishExecution(actualResult);
    flushMicrotasks();
    expect(outcome).toBe(actualResult);
    expect(loggedOut).toBeTrue();
    expect(network.doWalletAction).toHaveBeenCalledTimes(1);
    expect(mempool.dispose).toHaveBeenCalledTimes(1);
    expect(utxo.dispose).toHaveBeenCalledTimes(1);
    expect(
      service.getActiveWalletActionProcessors()()[wallet.getIdWithAccount()],
    ).toBeFalse();
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
  }));
  it('hands queued same-ID replacement work to its own runner after the closing executor settles', fakeAsync(() => {
    ready(wallet);
    let completeOld!: (result: WalletActionResultWithError) => void;
    const oldExecution = new Promise<WalletActionResultWithError>(
      (resolve) => (completeOld = resolve),
    );
    network.doWalletAction.and.callFake(
      async (_action: WalletAction, owner: AppWallet) => {
        return owner === wallet ? oldExecution : { success: true };
      },
    );
    let oldOutcome: WalletActionResultWithError | undefined;
    void enqueue().then((result) => (oldOutcome = result));
    flushMicrotasks();
    void wallets.logout();
    flushMicrotasks();
    const replacement = createWallet();
    own(replacement);
    ready(replacement);
    let replacementOutcome: WalletActionResultWithError | undefined;
    void enqueue().then((result) => (replacementOutcome = result));
    flushMicrotasks();
    expect(network.doWalletAction).toHaveBeenCalledTimes(1);
    expect(replacementOutcome).toBeUndefined();
    const actualOldResult = { success: true };
    completeOld(actualOldResult);
    flushMicrotasks();
    expect(oldOutcome).toBe(actualOldResult);
    expect(replacementOutcome).toEqual({ success: true });
    expect(network.doWalletAction).toHaveBeenCalledTimes(2);
    expect(network.doWalletAction.calls.mostRecent().args[1]).toBe(replacement);
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
    void wallets.logout();
    flushMicrotasks();
  }));

  it('starts monitoring for a queued same-ID owner even when it is deselected before handoff', fakeAsync(() => {
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    let finishOld!: (result: WalletActionResultWithError) => void;
    network.doWalletAction.and.callFake(
      async (_action: WalletAction, owner: AppWallet) =>
        owner === wallet
          ? new Promise((resolve) => (finishOld = resolve))
          : { success: true },
    );
    void enqueue();
    flushMicrotasks();
    void wallets.logout();
    flushMicrotasks();

    const replacement = createWallet();
    own(replacement);
    let replacementCompleted = false;
    void enqueue().then((result) => (replacementCompleted = result.success));
    flushMonitoring();
    void wallets.deselectCurrentWallet();
    flushMonitoring();

    finishOld({ success: true });
    flushMonitoring();

    expect(replacementCompleted).toBeTrue();
    expect(network.doWalletAction.calls.mostRecent().args[1]).toBe(replacement);
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(2);
    void wallets.logout();
    flushMonitoring();
  }));

  it('keeps KAS EIP-1193 sends inside the owned queue', fakeAsync(() => {
    ready(wallet);
    const handler = TestBed.inject(EthereumHandleActionRequestService);
    (handler.isKasAction as jasmine.Spy).and.returnValue(true);
    const request: WalletAction = {
      type: WalletActionType.EIP1193_PROVIDER_REQUEST,
      data: {
        method: EIP1193RequestType.KAS_SEND_TRANSACTION,
        params: [{}, {}],
      } as any,
    };
    let result: WalletActionResultWithError | undefined;
    let finish!: (value: WalletActionResultWithError) => void;
    network.doWalletAction.and.returnValue(
      new Promise((resolve) => (finish = resolve)),
    );

    void (service as any).doWalletAction(request, async () => undefined).then(
      (value: WalletActionResultWithError) => (result = value),
    );
    flushMicrotasks();

    expect(network.doWalletAction).toHaveBeenCalledOnceWith(
      request,
      wallet,
      jasmine.any(Function),
    );
    expect(handler.doEIP1193ProviderRequest).not.toHaveBeenCalled();
    expect(wallets.getActionMonitoringOwners()).toEqual([wallet]);
    expect(result).toBeUndefined();
    finish({ success: true });
    flushMicrotasks();
    expect(result).toEqual({ success: true });
    expect(wallets.getActionMonitoringOwners()).toEqual([]);
  }));

  it('waits for every repeated action execution before releasing its owner', fakeAsync(() => {
    ready(wallet);
    (window as any).repeatAction = 2;
    let finishRepeated!: (result: WalletActionResultWithError) => void;
    network.doWalletAction.and.returnValues(
      Promise.resolve({ success: true }),
      new Promise((resolve) => (finishRepeated = resolve)),
    );
    let callerCompleted = false;

    void enqueue().then(() => (callerCompleted = true));
    flushMicrotasks();

    expect(network.doWalletAction).toHaveBeenCalledTimes(2);
    expect(callerCompleted).toBeTrue();
    expect(wallets.getActionMonitoringOwners()).toEqual([wallet]);

    finishRepeated({ success: true });
    flushMicrotasks();

    expect(wallets.getActionMonitoringOwners()).toEqual([]);
  }));

  it('preserves real readiness for a dispatched multi-step action while canceling normal waiters', fakeAsync(() => {
    ready(wallet);
    let revealReady!: () => void;
    let waitingForReveal = false;
    network.doWalletAction.and.callFake(async () => {
      // Simulate a submitted commit adding pending UTXOs before its reveal.
      (wallet as any).utxoProcessorManagerPendingUtxoPromise =
        new Promise<void>((resolve) => {
          revealReady = resolve;
          (wallet as any).utxoProcessorManagerPendingUtxoResolve = resolve;
        });
      waitingForReveal = true;
      await wallet.waitForWalletToBeReadyForTransactions({
        finishingDispatchedAction: true,
      });
      return { success: true };
    });
    let outcome: WalletActionResultWithError | undefined;
    void enqueue().then((result) => (outcome = result));
    flushMicrotasks();
    expect(waitingForReveal).toBeTrue();
    let normalCanceled: unknown;
    void wallet
      .waitForWalletToBeReadyForTransactions()
      .catch((error) => (normalCanceled = error));
    let loggedOut = false;
    void wallets.logout().then(() => (loggedOut = true));
    flushMicrotasks();
    expect(normalCanceled).toEqual(jasmine.any(WalletDisposedError));
    expect(outcome).toBeUndefined();
    expect(loggedOut).toBeFalse();
    revealReady();
    flushMicrotasks();
    expect(outcome).toEqual({ success: true });
    expect(loggedOut).toBeTrue();
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
  }));
  it('reconnects a disposed dispatched owner after UI refs are cleared, then fully retires it', fakeAsync(() => {
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    let continueToReadiness!: () => void;
    const actualResult = { success: true };
    network.doWalletAction.and.callFake(async () => {
      await new Promise<void>((resolve) => (continueToReadiness = resolve));
      await wallet.waitForWalletToBeReadyForTransactions({
        finishingDispatchedAction: true,
      });
      return actualResult;
    });
    let outcome: WalletActionResultWithError | undefined;
    void enqueue().then((result) => (outcome = result));
    flushMicrotasks();
    const originalProcessor = network.processors[0];
    originalProcessor.balance.update((value) => ({ ...value, outgoing: 1n }));
    flushMonitoring();
    continueToReadiness();
    flushMicrotasks();
    let loggedOut = false;
    void wallets.logout().then(() => (loggedOut = true));
    flushMicrotasks();
    expect(wallets.getAllWallets()()).toBeUndefined();
    expect(wallets.getActionMonitoringOwners()).toEqual([wallet]);
    expect(outcome).toBeUndefined();

    disconnected.set(RpcConnectionStatus.DISCONNECTED);
    flushMonitoring();
    expect(originalProcessor.dispose).toHaveBeenCalledTimes(1);
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    expect(outcome).toBe(actualResult);
    expect(loggedOut).toBeTrue();
    expect(network.mempools.length).toBe(2);
    expect(network.processors.length).toBe(2);
    for (const manager of [...network.mempools, ...network.processors]) {
      expect(manager.dispose).toHaveBeenCalledTimes(1);
      manager.readMempool.calls.reset();
      manager.readBalance.calls.reset();
      manager.mempool.set({ sending: [], receiving: [] });
      manager.balance.update((value) => ({ ...value, mature: 2n }));
    }
    flushMonitoring();
    for (const manager of [...network.mempools, ...network.processors]) {
      expect(manager.readMempool).not.toHaveBeenCalled();
      expect(manager.readBalance).not.toHaveBeenCalled();
    }
    expect(wallets.getActionMonitoringOwners()).toEqual([]);
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
    disconnected.set(RpcConnectionStatus.DISCONNECTED);
    flushMonitoring();
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(2);
    void wallet.startListiningToWalletActions();
    flushMicrotasks();
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(2);
  }));

  it('keeps the reconnect initialization needed by dispatched work when logout arrives mid-init', fakeAsync(() => {
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    let continueToReadiness!: () => void;
    network.doWalletAction.and.callFake(async () => {
      await new Promise<void>((resolve) => (continueToReadiness = resolve));
      await wallet.waitForWalletToBeReadyForTransactions({
        finishingDispatchedAction: true,
      });
      return { success: true };
    });
    let completed = false;
    void enqueue().then(() => (completed = true));
    flushMicrotasks();
    network.processors[0].balance.update((value) => ({
      ...value,
      outgoing: 1n,
    }));
    flushMonitoring();
    continueToReadiness();
    flushMicrotasks();
    disconnected.set(RpcConnectionStatus.DISCONNECTED);
    flushMonitoring();
    let initialize!: (manager: ReturnType<typeof monitoringFixture>) => void;
    network.initMempoolTransactionManager.and.returnValue(
      new Promise((resolve) => (initialize = resolve)),
    );
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(2);
    let loggedOut = false;
    void wallets.logout().then(() => (loggedOut = true));
    flushMicrotasks();
    const rebuiltMempool = monitoringFixture();
    initialize(rebuiltMempool);
    flushMonitoring();
    expect(completed).toBeTrue();
    expect(loggedOut).toBeTrue();
    expect(network.initUtxoProcessorManager).toHaveBeenCalledTimes(2);
    expect(rebuiltMempool.dispose).toHaveBeenCalledTimes(1);
    expect(wallets.getActionMonitoringOwners()).toEqual([]);
  }));

  it('defers same-ID selection monitoring while old owner reconnects, then hands off after unsubscribe', fakeAsync(() => {
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    let finishOld!: (result: WalletActionResultWithError) => void;
    const oldExecution = new Promise<WalletActionResultWithError>(
      (resolve) => (finishOld = resolve),
    );
    network.doWalletAction.and.callFake(
      async (_action: WalletAction, owner: AppWallet) => {
        return owner === wallet ? oldExecution : { success: true };
      },
    );
    void enqueue();
    flushMicrotasks();
    void wallets.logout();
    flushMicrotasks();
    const replacement = createWallet();
    own(replacement);
    let replacementCompleted = false;
    void enqueue().then((result) => (replacementCompleted = result.success));
    flushMonitoring();
    expect(replacement.getUtxoProcessorManager()).toBeUndefined();
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(1);
    disconnected.set(RpcConnectionStatus.DISCONNECTED);
    flushMonitoring();
    disconnected.set(RpcConnectionStatus.CONNECTED);
    flushMonitoring();
    expect(wallet.getUtxoProcessorManager()).toBeDefined();
    expect(replacement.getUtxoProcessorManager()).toBeUndefined();
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(2);
    expect(network.mempools.filter((manager) => !manager.disposed).length).toBe(
      1,
    );
    expect(replacementCompleted).toBeFalse();
    finishOld({ success: true });
    flushMonitoring();
    expect(replacementCompleted).toBeTrue();
    expect(network.doWalletAction).toHaveBeenCalledTimes(2);
    expect(network.doWalletAction.calls.mostRecent().args[1]).toBe(replacement);
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(3);
    expect(network.mempools[0].disposed).toBeTrue();
    expect(network.mempools[1].disposed).toBeTrue();
    expect(network.mempools[2].disposed).toBeFalse();
    expect(network.mempools.filter((manager) => !manager.disposed).length).toBe(
      1,
    );
    expect(wallets.getActionMonitoringOwners()).toEqual([]);
    expect(service.getWalletIdsWithAccountsThatHaveWork()).toEqual([]);
    void wallets.logout();
    flushMonitoring();
    expect(network.mempools.every((manager) => manager.disposed)).toBeTrue();
    expect(network.processors.every((manager) => manager.disposed)).toBeTrue();
  }));
});
