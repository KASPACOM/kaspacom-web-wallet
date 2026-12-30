import {
  EnvironmentInjector,
  effect,
  untracked,
  Signal,
  signal,
  WritableSignal,
} from '@angular/core';
import { PrivateKey } from '../../../public/kaspa/kaspa';
import { KaspaNetworkActionsService } from '../services/kaspa-netwrok-services/kaspa-network-actions.service';
import {
  SavedWalletAccount,
  SavedWalletData,
} from '../types/saved-wallet-data';
import { TotalBalanceWithUtxosInterface } from '../types/kaspa-network/total-balance-with-utxos.interface';
import { UtxoProcessorManager } from './UtxoProcessorManager';
import { RpcConnectionStatus } from '../types/kaspa-network/rpc-connection-status.enum';
import { BalanceData } from '../types/kaspa-network/balance-event.interface';
import { MempoolTransactionManager } from './MempoolTransactionManager';
import { IMempoolResultEntry } from '../types/kaspa-network/mempool-result.interface';
import { Subscription } from 'rxjs';
import { ethers } from 'ethers';
import { BaseEthereumProvider } from '../services/etherium-services/base-ethereum-provider';
import { EthereumWalletChainManager } from '../services/etherium-services/etherium-wallet-chain.manager';
import { KaspaWalletMnemonicActionsService } from '../services/kaspa-netwrok-services/kaspa-wallet-mnemonic-actions.service';
import {
  computeDegradedL2WalletState,
  computeFreshL2WalletState,
} from './l2-wallet-state';

export class WalletDisposedError extends Error {
  constructor() {
    super('Wallet was closed before the action could start');
    this.name = 'WalletDisposedError';
  }
}

export interface L2WalletState {
  chainId: number | undefined;
  address: string | undefined;
  balance: bigint;
  balanceFormatted: number;
  availability: 'fresh' | 'stale' | 'unavailable';
}

export class AppWallet {
  private id: number;
  private name: string;
  private hasMnemonic: boolean;
  private accountData: SavedWalletAccount | undefined;
  private privateKey: PrivateKey;
  private version: number | undefined = undefined;
  private balanceSignal: WritableSignal<
    undefined | TotalBalanceWithUtxosInterface
  > = signal(undefined);
  private utxoProcessorManager: UtxoProcessorManager | undefined = undefined;
  private mempoolTransactionsManager: MempoolTransactionManager | undefined =
    undefined;
  private lifecycle: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private disposed = false;
  private readonly disposalController = new AbortController();
  private permanentDisposal?: Promise<void>;
  private executingAction = false;
  private activeActionsCompletion?: Promise<void>;
  private activeActionsResolve?: () => void;
  private chainSubscription?: Subscription;
  private l2StateGeneration = 0;
  private walletStateBalance: WritableSignal<undefined | BalanceData> =
    signal(undefined);
  private mempoolTransactionsSignal: WritableSignal<
    IMempoolResultEntry | undefined
  > = signal(undefined);
  private isCurrentlyActiveSingal = signal(false);
  private l2WalletStateSignal: WritableSignal<L2WalletState | undefined> =
    signal(undefined);
  private currentMempoolManagerTransactionSignalSubscription:
    undefined | Subscription = undefined;
  private currentUtxoProcessorManagerTransactionSignalSubscription:
    undefined | Subscription = undefined;

  // Promises
  private utxoProcessorManagerPendingUtxoPromise: Promise<unknown> | undefined =
    undefined;
  private utxoProcessorManagerPendingUtxoResolve:
    undefined | ((v?: any) => void) = undefined;
  private mempoolTransactionsManagerPendingPromise:
    Promise<unknown> | undefined = undefined;
  private mempoolTransactionsManagerPendingResolve:
    undefined | ((v?: any) => void) = undefined;

  private readonly kaspaNetworkActionsService: KaspaNetworkActionsService;
  private readonly kaspaWalletMnemonicActionsService: KaspaWalletMnemonicActionsService;
  private readonly ethereumWalletChainManager: EthereumWalletChainManager;

  constructor(
    savedWalletData: SavedWalletData,
    shoudLoadBalance: boolean,
    account: SavedWalletAccount | undefined,
    private readonly injector: EnvironmentInjector,
  ) {
    this.id = savedWalletData.id;
    this.name = savedWalletData.name;
    this.accountData = account;
    this.hasMnemonic = !!savedWalletData.mnemonic;
    this.version = savedWalletData.version;
    this.ethereumWalletChainManager = this.injector.get(
      EthereumWalletChainManager,
    );
    this.kaspaNetworkActionsService = this.injector.get(
      KaspaNetworkActionsService,
    );
    this.kaspaWalletMnemonicActionsService = this.injector.get(
      KaspaWalletMnemonicActionsService,
    );

    if (!savedWalletData.privateKey && !savedWalletData.mnemonic) {
      throw new Error('Wallet must have a private key or a mnemonic');
    }

    if (savedWalletData.privateKey) {
      this.privateKey = new PrivateKey(savedWalletData.privateKey);
    } else {
      const memonicPk =
        this.kaspaWalletMnemonicActionsService.getPrivateKeyFromMnemonic(
          savedWalletData.mnemonic!,
          account!.derivedPath,
          savedWalletData.password,
        );

      if (!memonicPk) {
        throw new Error('No memonic to this wallet data');
      }

      this.privateKey = new PrivateKey(memonicPk);
    }

    this.utxoProcessorManagerPendingUtxoPromise = new Promise((resolve) => {
      this.utxoProcessorManagerPendingUtxoResolve = resolve;
    });

    this.mempoolTransactionsManagerPendingPromise = new Promise((resolve) => {
      this.mempoolTransactionsManagerPendingResolve = resolve;
    });

    if (shoudLoadBalance) {
      this.refreshUtxosBalance();
    }

    if (this.ethereumWalletChainManager.getCurrentChainSignal()()) {
      void this.updateL2WalletState();
    }

    this.chainSubscription = this.watchSignal(
      this.ethereumWalletChainManager.getCurrentChainSignal(),
      () => {
        void this.updateL2WalletState();
      },
    );
  }

  getId(): number {
    return this.id;
  }

  getIdWithAccount(): string {
    return `${this.id}-${this.accountData ? this.accountData.derivedPath : 'no-account'}`;
  }

  getDisplayName(): string {
    return this.accountData?.name
      ? `${this.name} (${this.accountData.name})`
      : this.name;
  }

  getName(): string {
    return this.name;
  }

  getAccountName(): string | undefined {
    return this.accountData?.name;
  }

  getDerivedPath(): string | undefined {
    return this.accountData?.derivedPath;
  }

  setName(name: string) {
    this.name = name;
  }

  setAccountName(name: string) {
    if (this.accountData) {
      this.accountData.name = name;
    }
  }

  getPrivateKey(): PrivateKey {
    return this.privateKey;
  }

  getAddress(): string {
    return this.kaspaNetworkActionsService.convertPrivateKeyToAddress(
      this.privateKey.toString(),
    );
  }

  getTotalBalanceAsSignal(): number | undefined {
    return this.balanceSignal() === undefined
      ? undefined
      : this.kaspaNetworkActionsService.sompiToNumber(
          this.balanceSignal()!.totalBalance,
        );
  }

  private watchSignal<T>(
    source: Signal<T>,
    next: (value: T) => void,
  ): Subscription {
    // toObservable's root-injector effect survives RxJS unsubscription. Own the
    // effect itself so stopping/discarding a wallet releases its reactive roots.
    const watcher = effect(
      () => {
        const value = source();
        untracked(() => next(value));
      },
      { injector: this.injector },
    );
    return new Subscription(() => watcher.destroy());
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycle.then(operation);
    // Keep subsequent stop/reconnect usable while returning the original error.
    this.lifecycle = result.catch(() => undefined);
    return result;
  }

  startListiningToWalletActions(): Promise<void> {
    const generation = this.lifecycleGeneration;
    return this.enqueueLifecycle(async () => {
      if (!this.canStart(generation)) {
        return;
      }
      try {
        await this.startMonitoring(generation);
      } catch (error) {
        try {
          await this.stopMonitoring();
        } catch (cleanupError) {
          console.warn('Failed to clean up wallet monitoring', cleanupError);
        }
        throw error;
      }
    });
  }

  private canStart(generation: number): boolean {
    return (
      (!this.disposed || this.executingAction) &&
      generation === this.lifecycleGeneration &&
      this.kaspaNetworkActionsService.getConnectionStatusSignal()() ===
        RpcConnectionStatus.CONNECTED
    );
  }

  private async initializeMonitoringManager<T extends { dispose(): Promise<void> }>(
    initialize: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    // Dispatched actions retain monitoring until they finish. Only startup
    // before execution is canceled when its wallet owner is disposed.
    const signal = this.executingAction
      ? undefined
      : this.disposalController.signal;
    if (!signal) return initialize();
    if (signal.aborted) throw new WalletDisposedError();
    let onDisposed!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      onDisposed = () => reject(new WalletDisposedError());
      signal.addEventListener('abort', onDisposed, { once: true });
    });
    const initialized = initialize(signal).then(async (manager) => {
      if (signal.aborted) {
        await manager.dispose();
        throw new WalletDisposedError();
      }
      return manager;
    });
    try {
      return await Promise.race([initialized, canceled]);
    } finally {
      signal.removeEventListener('abort', onDisposed);
    }
  }

  private async startMonitoring(generation: number): Promise<void> {
    if (!this.mempoolTransactionsManager) {
      const manager =
        await this.initializeMonitoringManager((signal) =>
          this.kaspaNetworkActionsService.initMempoolTransactionManager(
            this.getAddress(),
            signal,
          ),
        );
      if (!this.canStart(generation)) {
        await manager.dispose();
        return;
      }
      this.mempoolTransactionsManager = manager;
      this.currentMempoolManagerTransactionSignalSubscription =
        this.watchSignal(
          this.mempoolTransactionsManager.getWalletMempoolTransactionsSignal(),
          (mempoolTransactionData) => {
            this.mempoolTransactionsSignal.set(mempoolTransactionData);

            if (mempoolTransactionData) {
              if (
                mempoolTransactionData.sending.length > 0 &&
                !this.mempoolTransactionsManagerPendingPromise
              ) {
                this.mempoolTransactionsManagerPendingPromise = new Promise(
                  (resolve) => {
                    this.mempoolTransactionsManagerPendingResolve = resolve;
                  },
                );
              }

              if (
                mempoolTransactionData.sending.length == 0 &&
                this.mempoolTransactionsManagerPendingPromise
              ) {
                this.mempoolTransactionsManagerPendingResolve?.();
                this.mempoolTransactionsManagerPendingPromise = undefined;
                this.mempoolTransactionsManagerPendingResolve = undefined;
              }
            }
          },
        );
    }

    if (!this.utxoProcessorManager) {
      const manager =
        await this.initializeMonitoringManager((signal) =>
          this.kaspaNetworkActionsService.initUtxoProcessorManager(
            this.getAddress(),
            signal,
          ),
        );
      if (!this.canStart(generation)) {
        await manager.dispose();
        return;
      }
      this.utxoProcessorManager = manager;

      this.currentUtxoProcessorManagerTransactionSignalSubscription =
        this.watchSignal(
          this.utxoProcessorManager.getUtxoBalanceStateSignal(),
          (balanceData) => {
            this.walletStateBalance.set(balanceData);
            this.refreshUtxosBalance();
            if (
              this.getCurrentWalletStateBalanceSignalValue() &&
              (this.getCurrentWalletStateBalanceSignalValue()!.outgoing > 0n ||
                this.getCurrentWalletStateBalanceSignalValue()!.pending > 0n)
            ) {
              this.mempoolTransactionsManager?.refreshMempoolTransactionsInBackground();
            }

            if (balanceData) {
              if (
                balanceData.outgoing > 0n &&
                !this.utxoProcessorManagerPendingUtxoPromise
              ) {
                this.utxoProcessorManagerPendingUtxoPromise = new Promise(
                  (resolve) => {
                    this.utxoProcessorManagerPendingUtxoResolve = resolve;
                  },
                );
              }

              if (
                balanceData.outgoing == 0n &&
                this.utxoProcessorManagerPendingUtxoPromise
              ) {
                this.utxoProcessorManagerPendingUtxoResolve?.();
                this.utxoProcessorManagerPendingUtxoPromise = undefined;
                this.utxoProcessorManagerPendingUtxoResolve = undefined;
              }
            }
          },
        );
    }
  }

  stopListiningToWalletActions(): Promise<void> {
    this.lifecycleGeneration++;
    return this.enqueueLifecycle(() => this.stopMonitoring());
  }

  dispose(): Promise<void> {
    if (this.permanentDisposal) return this.permanentDisposal;
    this.disposed = true;
    // A dispatched action may already be rebuilding its monitoring after a
    // disconnect. Preserve that generation until execution is actually finished.
    if (!this.executingAction) this.lifecycleGeneration++;
    this.l2StateGeneration++;
    this.disposalController.abort();
    // Submitted multi-step work can still need real readiness before its reveal.
    // Normal waiters abort independently and cannot advance to new execution.
    if (!this.executingAction) this.releaseReadinessWaiters();
    this.chainSubscription?.unsubscribe();
    this.chainSubscription = undefined;
    const activeActionsCompletion = this.activeActionsCompletion;
    this.permanentDisposal = (async () => {
      // Keep the lifecycle queue available for a finishing action's reconnect.
      // Waiting inside it would deadlock that reconnect behind permanent disposal.
      await activeActionsCompletion;
      this.lifecycleGeneration++;
      await this.enqueueLifecycle(() => this.stopMonitoring());
    })();
    return this.permanentDisposal;
  }

  beginActionExecution(): () => void {
    this.throwIfDisposed();
    this.executingAction = true;
    return () => {
      this.executingAction = false;
      if (this.disposed) this.releaseReadinessWaiters();
    };
  }

  private releaseReadinessWaiters(): void {
    this.mempoolTransactionsManagerPendingResolve?.();
    this.utxoProcessorManagerPendingUtxoResolve?.();
  }

  getDisposalSignal(): AbortSignal {
    return this.disposalController.signal;
  }

  throwIfDisposed(): void {
    if (this.disposed) throw new WalletDisposedError();
  }

  private async stopMonitoring(): Promise<void> {
    this.currentMempoolManagerTransactionSignalSubscription?.unsubscribe();
    this.currentUtxoProcessorManagerTransactionSignalSubscription?.unsubscribe();
    this.currentMempoolManagerTransactionSignalSubscription = undefined;
    this.currentUtxoProcessorManagerTransactionSignalSubscription = undefined;
    const utxoManager = this.utxoProcessorManager;
    const mempoolManager = this.mempoolTransactionsManager;
    this.utxoProcessorManager = undefined;
    this.mempoolTransactionsManager = undefined;
    this.walletStateBalance.set(undefined);
    this.mempoolTransactionsSignal.set(undefined);
    const results = await Promise.allSettled([
      utxoManager?.dispose(),
      mempoolManager?.dispose(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  }

  resetL1NetworkState(): void {
    this.balanceSignal.set(undefined);
    this.walletStateBalance.set(undefined);
    this.mempoolTransactionsSignal.set(undefined);
  }

  isCurrentlyActive(): boolean {
    return this.isCurrentlyActiveSingal();
  }

  setIsCurrentlyActive(isActive: boolean) {
    if (isActive) {
      this.throwIfDisposed();
      this.activeActionsCompletion ??= new Promise((resolve) => {
        this.activeActionsResolve = resolve;
      });
    } else {
      this.activeActionsResolve?.();
      this.activeActionsCompletion = undefined;
      this.activeActionsResolve = undefined;
    }
    this.isCurrentlyActiveSingal.set(isActive);
  }

  getUtxoProcessorManager(): UtxoProcessorManager | undefined {
    return this.utxoProcessorManager;
  }

  // This is only update once
  getBalanceSignal(): Signal<undefined | TotalBalanceWithUtxosInterface> {
    return this.balanceSignal.asReadonly();
  }

  async refreshUtxosBalance(): Promise<void> {
    try {
      const value =
        await this.kaspaNetworkActionsService.getWalletBalanceAndUtxos(
          this.getAddress(),
        );
      this.balanceSignal.set(value);
    } catch (error) {
      console.error(
        'Failed to load balance for wallet ' + this.getAddress(),
        error,
      );
    }
  }

  // This is keeps updating
  getWalletUtxoStateBalanceSignal(): Signal<undefined | BalanceData> {
    return this.walletStateBalance.asReadonly();
  }

  // This is keeps updating, the other one is just to show on the select wallet page
  getCurrentWalletStateBalanceSignalValue(): BalanceData | undefined {
    return this.getWalletUtxoStateBalanceSignal()();
  }

  getMempoolTransactionsSignal(): Signal<IMempoolResultEntry | undefined> {
    return this.mempoolTransactionsSignal.asReadonly();
  }

  getMempoolTransactionsSignalValue(): IMempoolResultEntry | undefined {
    return this.getMempoolTransactionsSignal()();
  }

  supportAccounts(): boolean {
    return !!this.version;
  }

  async waitForWalletToBeReadyForTransactions(options?: {
    finishingDispatchedAction: boolean;
  }): Promise<void> {
    if (options?.finishingDispatchedAction && this.executingAction) {
      // An already-authorized commit/reveal action keeps its genuine readiness
      // gates and monitoring until its executor settles, even during logout.
      await this.waitForMonitoringReadiness();
      return;
    }
    this.throwIfDisposed();
    let onDisposed!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      onDisposed = () => reject(new WalletDisposedError());
      this.disposalController.signal.addEventListener('abort', onDisposed, {
        once: true,
      });
    });
    try {
      await Promise.race([this.waitForMonitoringReadiness(), canceled]);
      this.throwIfDisposed();
    } finally {
      this.disposalController.signal.removeEventListener('abort', onDisposed);
    }
  }

  private async waitForMonitoringReadiness(): Promise<void> {
    await this.mempoolTransactionsManagerPendingPromise;
    await this.utxoProcessorManagerPendingUtxoPromise;
  }

  getL2WalletAddress(): string {
    const wallet = new ethers.Wallet(this.getPrivateKey().toString());
    return wallet.address;
  }

  private async updateL2WalletState() {
    if (this.disposed) {
      return;
    }
    const generation = ++this.l2StateGeneration;
    if (this.ethereumWalletChainManager.getCurrentChainSignal()()) {
      if (
        Number(this.ethereumWalletChainManager.getCurrentChainSignal()()) !=
        this.l2WalletStateSignal()?.chainId
      ) {
        this.l2WalletStateSignal.set(undefined);
      }

      const chainId = Number(
        this.ethereumWalletChainManager.getCurrentChainSignal()(),
      );
      try {
        const address = await this.getL2WalletAddress();
        const balance = await this.getL2Balance();
        const nativeCurrencyDecimals =
          this.getL2Provider()!.getConfig().nativeCurrency.decimals;

        if (this.disposed || generation !== this.l2StateGeneration) {
          return;
        }
        this.l2WalletStateSignal.set(
          computeFreshL2WalletState(chainId, {
            address,
            balance,
            nativeCurrencyDecimals,
          }),
        );
      } catch (error) {
        if (this.disposed || generation !== this.l2StateGeneration) {
          return;
        }
        console.warn('L2 balance is temporarily unavailable', error);
        this.l2WalletStateSignal.set(
          computeDegradedL2WalletState(chainId, this.l2WalletStateSignal()),
        );
      }
    } else {
      this.l2WalletStateSignal.set(undefined);
    }
  }

  async getL2Wallet(): Promise<ethers.Wallet | undefined> {
    return this.ethereumWalletChainManager
      .getCurrentWalletProvider()
      ?.getChainWallet(this.getPrivateKey().toString());
  }

  getL2Provider(): BaseEthereumProvider | undefined {
    return this.ethereumWalletChainManager.getCurrentWalletProvider();
  }

  getL2WalletStateSignal(): Signal<L2WalletState | undefined> {
    return this.l2WalletStateSignal.asReadonly();
  }

  /**
   * Refresh the L2 wallet balance - call this after L2 transactions
   */
  async refreshL2Balance(): Promise<void> {
    await this.updateL2WalletState();
  }

  private async getL2Balance(): Promise<bigint> {
    const l2Address = this.getL2WalletAddress();

    if (!l2Address) {
      return 0n;
    }

    const balance = await this.ethereumWalletChainManager
      .getCurrentWalletProvider()!
      .getWalletBalance(l2Address);

    return balance;
  }

  isHasMnemonic(): boolean {
    return this.hasMnemonic;
  }
}
