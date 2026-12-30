import { EnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import init from '../../../public/kaspa/kaspa';
import { AppWallet, WalletDisposedError } from './AppWallet';
import { KaspaNetworkActionsService } from '../services/kaspa-netwrok-services/kaspa-network-actions.service';
import { KaspaWalletMnemonicActionsService } from '../services/kaspa-netwrok-services/kaspa-wallet-mnemonic-actions.service';
import { EthereumWalletChainManager } from '../services/etherium-services/etherium-wallet-chain.manager';
import { RpcConnectionStatus } from '../types/kaspa-network/rpc-connection-status.enum';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

describe('AppWallet monitoring lifecycle', () => {
  const chain = signal<string | undefined>(undefined);
  const readChain = jasmine.createSpy('readChain').and.callFake(() => chain());
  let network: ReturnType<typeof networkFixture>;
  let wallet: AppWallet;

  function managerFixture() {
    return {
      dispose: jasmine.createSpy('dispose').and.resolveTo(),
      getWalletMempoolTransactionsSignal: () => signal(undefined),
      getUtxoBalanceStateSignal: () => signal(undefined),
    };
  }
  function networkFixture() {
    return {
      getConnectionStatusSignal: () => signal(RpcConnectionStatus.CONNECTED),
      convertPrivateKeyToAddress: () => 'kaspatest:fixture',
      initMempoolTransactionManager: jasmine
        .createSpy('initMempool')
        .and.callFake(async (_address: string, _signal?: AbortSignal) => managerFixture()),
      initUtxoProcessorManager: jasmine
        .createSpy('initUtxo')
        .and.callFake(async (_address: string, _signal?: AbortSignal) => managerFixture()),
      getWalletBalanceAndUtxos: jasmine.createSpy().and.resolveTo(undefined),
    };
  }

  beforeAll(async () => {
    await init({ module_or_path: '/kaspa/kaspa_bg.wasm' });
  });
  beforeEach(() => {
    chain.set(undefined);
    network = networkFixture();
    TestBed.configureTestingModule({
      providers: [
        { provide: KaspaNetworkActionsService, useValue: network },
        { provide: KaspaWalletMnemonicActionsService, useValue: {} },
        {
          provide: EthereumWalletChainManager,
          useValue: { getCurrentChainSignal: () => readChain },
        },
      ],
    });
    wallet = new AppWallet(
      { id: 1, name: 'fixture', privateKey: '0'.repeat(63) + '1' },
      false,
      undefined,
      TestBed.inject(EnvironmentInjector),
    );
    TestBed.tick();
  });
  afterEach(async () => {
    await wallet.dispose();
  });

  it('disposes a late manager instead of resurrecting after stop', async () => {
    const initialized = deferred<ReturnType<typeof managerFixture>>();
    const lateManager = managerFixture();
    network.initMempoolTransactionManager.and.returnValue(initialized.promise);
    const started = wallet.startListiningToWalletActions();
    await Promise.resolve();
    const stopped = wallet.stopListiningToWalletActions();
    initialized.resolve(lateManager);
    await Promise.all([started, stopped]);
    expect(lateManager.dispose).toHaveBeenCalledTimes(1);
    expect(network.initUtxoProcessorManager).not.toHaveBeenCalled();
    expect(wallet.getUtxoProcessorManager()).toBeUndefined();
  });

  it('serializes duplicate starts and a stop/reconnect into one current pair', async () => {
    const oldMempool = managerFixture();
    const oldUtxo = managerFixture();
    network.initMempoolTransactionManager.and.resolveTo(oldMempool);
    network.initUtxoProcessorManager.and.resolveTo(oldUtxo);
    await Promise.all([
      wallet.startListiningToWalletActions(),
      wallet.startListiningToWalletActions(),
    ]);
    expect(network.initMempoolTransactionManager).toHaveBeenCalledTimes(1);
    expect(network.initUtxoProcessorManager).toHaveBeenCalledTimes(1);
    const cleanup = deferred<void>();
    oldUtxo.dispose.and.returnValue(cleanup.promise);
    const stopped = wallet.stopListiningToWalletActions();
    const reconnected = wallet.startListiningToWalletActions();
    cleanup.resolve();
    await Promise.all([stopped, reconnected]);
    expect(oldUtxo.dispose).toHaveBeenCalledTimes(1);
    expect(oldMempool.dispose).toHaveBeenCalledTimes(1);
    expect(network.initUtxoProcessorManager).toHaveBeenCalledTimes(2);
  });

  it('cleans its initialized sibling and surfaces a startup failure', async () => {
    const mempool = managerFixture();
    const failure = new Error('processor failed');
    network.initMempoolTransactionManager.and.resolveTo(mempool);
    network.initUtxoProcessorManager.and.rejectWith(failure);
    await expectAsync(wallet.startListiningToWalletActions()).toBeRejectedWith(
      failure,
    );
    expect(mempool.dispose).toHaveBeenCalledTimes(1);
  });

  it('attempts both manager cleanups even when one fails and can start again', async () => {
    const mempool = managerFixture();
    const utxo = managerFixture();
    const failure = new Error('stop failed');
    network.initMempoolTransactionManager.and.resolveTo(mempool);
    network.initUtxoProcessorManager.and.resolveTo(utxo);
    await wallet.startListiningToWalletActions();
    utxo.dispose.and.rejectWith(failure);
    await expectAsync(wallet.stopListiningToWalletActions()).toBeRejectedWith(
      failure,
    );
    expect(mempool.dispose).toHaveBeenCalledTimes(1);
    await wallet.startListiningToWalletActions();
    utxo.dispose.and.resolveTo();
  });

  it('keeps the chain subscription on reusable stop, but removes it on permanent dispose', async () => {
    const refresh = spyOn<any>(wallet, 'updateL2WalletState').and.resolveTo();
    await wallet.stopListiningToWalletActions();
    chain.set('1');
    TestBed.tick();
    expect(refresh).toHaveBeenCalledTimes(1);
    await wallet.dispose();
    readChain.calls.reset();
    chain.set('2');
    TestBed.tick();
    expect(readChain).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    await wallet.startListiningToWalletActions();
    expect(network.initMempoolTransactionManager).not.toHaveBeenCalled();
  });
  it('rejects pending readiness on permanent disposal without treating reusable stop as cancellation', async () => {
    const readiness = wallet.waitForWalletToBeReadyForTransactions();
    const canceled =
      expectAsync(readiness).toBeRejectedWithError(WalletDisposedError);
    await wallet.stopListiningToWalletActions();
    expect(wallet.getDisposalSignal().aborted).toBeFalse();
    await wallet.dispose();
    await canceled;
    await expectAsync(
      wallet.waitForWalletToBeReadyForTransactions(),
    ).toBeRejectedWithError(WalletDisposedError);
  });
  it('propagates malformed RPC startup errors after cleaning its sibling manager', async () => {
    const mempool = managerFixture();
    const failure = new Error('error processing JSON: missing field `id`');
    network.initMempoolTransactionManager.and.resolveTo(mempool);
    network.initUtxoProcessorManager.and.rejectWith(failure);
    await expectAsync(wallet.startListiningToWalletActions()).toBeRejectedWith(failure);
    expect(mempool.dispose).toHaveBeenCalledTimes(1);
  });

  it('cancels a startup connection wait when its wallet is disposed', async () => {
    network.initMempoolTransactionManager.and.callFake(
      (_address: string, signal?: AbortSignal) => new Promise<ReturnType<typeof managerFixture>>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new WalletDisposedError()), { once: true });
      }),
    );
    const started = wallet.startListiningToWalletActions();
    await Promise.resolve();
    const rejected = expectAsync(started).toBeRejectedWithError(WalletDisposedError);
    await wallet.dispose();
    await rejected;
  });

  it('retains ownership until late initialization has been cleaned before disposal resolves', async () => {
    const initialized = deferred<ReturnType<typeof managerFixture>>();
    const lateManager = managerFixture();
    network.initMempoolTransactionManager.and.returnValue(initialized.promise);
    const started = wallet.startListiningToWalletActions();
    await Promise.resolve();
    let complete = false;
    const disposed = wallet.dispose().then(() => { complete = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(complete).toBeFalse();
    initialized.resolve(lateManager);
    await Promise.all([started, disposed]);
    expect(lateManager.dispose).toHaveBeenCalledTimes(1);
    expect(network.initUtxoProcessorManager).not.toHaveBeenCalled();
  });

  it('preserves reconnect started during validation after execution begins', async () => {
    const initialized = deferred<ReturnType<typeof managerFixture>>();
    const manager = managerFixture();
    network.initMempoolTransactionManager.and.returnValue(initialized.promise);
    wallet.setIsCurrentlyActive(true);
    const started = wallet.startListiningToWalletActions();
    await Promise.resolve();
    const finishExecution = wallet.beginActionExecution();
    const disposed = wallet.dispose();
    const startupSignal = network.initMempoolTransactionManager.calls.mostRecent().args[1];
    expect(startupSignal!.aborted).toBeFalse();
    initialized.resolve(manager);
    await started;
    expect(manager.dispose).not.toHaveBeenCalled();
    finishExecution();
    wallet.setIsCurrentlyActive(false);
    await disposed;
    expect(manager.dispose).toHaveBeenCalledTimes(1);
  });

});
