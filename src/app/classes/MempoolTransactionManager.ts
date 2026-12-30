import { Signal, signal } from '@angular/core';
import { RpcClient } from '../../../public/kaspa/kaspa';
import {
  IMempoolResult,
  IMempoolResultEntry,
} from '../types/kaspa-network/mempool-result.interface';
import { UtxoChangedEvent } from '../types/kaspa-network/utxo-changed-event.interface';
import { isMalformedKaspaRpcResponseError } from '../observability/kaspa-rpc-errors';

export type KaspaRpcErrorHandler = (
  error: unknown,
  method: string,
  handled: boolean,
) => Error;

export class MempoolTransactionManager {
  private walletMempoolTransactionsSignal = signal<
    IMempoolResultEntry | undefined
  >(undefined);
  private utxoChangedEventListenerWithBind: ((event: any) => void) | undefined =
    undefined;
  private transactionConfirmedPromise: Promise<void> | undefined;
  private transactionConfirmedResolve: (() => void) | undefined;
  private disposed = false;
  private initialization?: Promise<void>;
  private disposal?: Promise<void>;
  private listening = false;
  private subscribed = false;

  constructor(
    private readonly rpc: RpcClient,
    private readonly publicAddress: string,
    private readonly onRpcError?: KaspaRpcErrorHandler,
  ) {
    this.utxoChangedEventListenerWithBind =
      this.utxoChangedEventListener.bind(this);
  }

  init(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('Mempool manager is disposed'));
    }
    this.initialization ??= this.initialize();
    return this.initialization;
  }

  private async initialize(): Promise<void> {
    try {
      this.rpc.addEventListener(
        'utxos-changed',
        this.utxoChangedEventListenerWithBind!,
      );
      this.listening = true;
      await this.runRpcOperation('subscribeUtxosChanged', () =>
        this.rpc.subscribeUtxosChanged([this.publicAddress]),
      );
      this.subscribed = true;
      await this.refreshMempoolTransactions();
    } catch (error) {
      this.disposed = true;
      try {
        await this.cleanup();
      } catch (cleanupError) {
        console.warn('Failed to clean up mempool initialization', cleanupError);
      }
      throw error;
    }
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.disposal ??= (async () => {
      // Initialization owns partial-failure cleanup and its caller owns the error.
      await this.initialization?.catch(() => undefined);
      await this.cleanup();
    })();
    return this.disposal;
  }

  private async cleanup(): Promise<void> {
    if (this.listening) {
      this.rpc.removeEventListener(
        'utxos-changed',
        this.utxoChangedEventListenerWithBind!,
      );
      this.listening = false;
    }
    this.transactionConfirmedResolve?.();
    this.transactionConfirmedPromise = undefined;
    this.transactionConfirmedResolve = undefined;
    if (this.subscribed) {
      this.subscribed = false;
      await this.rpc.unsubscribeUtxosChanged([this.publicAddress]);
    }
  }

  async refreshMempoolTransactions(handled = false) {
    if (this.disposed) {
      return;
    }

    const mempoolTransactions = (await this.runRpcOperation(
      'getMempoolEntriesByAddresses',
      () =>
        this.rpc.getMempoolEntriesByAddresses({
          addresses: [this.publicAddress],
          filterTransactionPool: false,
          includeOrphanPool: false,
        }),
      handled,
    )) as any as IMempoolResult;

    if (this.disposed) {
      return;
    }

    const currentWalletEntries = mempoolTransactions.entries[0];

    this.walletMempoolTransactionsSignal.set(currentWalletEntries);

    if (
      this.transactionConfirmedPromise &&
      currentWalletEntries.sending.length == 0
    ) {
      this.transactionConfirmedResolve!();
    }
  }

  private utxoChangedEventListener(event: UtxoChangedEvent) {
    this.refreshMempoolTransactionsInBackground();
  }

  refreshMempoolTransactionsInBackground(): void {
    void this.refreshMempoolTransactions(true).catch((error) => {
      if (!isMalformedKaspaRpcResponseError(error)) {
        console.warn('Background mempool refresh failed', error);
      }
    });
  }

  private async runRpcOperation<T>(
    method: string,
    operation: () => Promise<T>,
    handled = false,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw this.onRpcError?.(error, method, handled) ?? error;
    }
  }

  getWalletMempoolTransactionsSignal(): Signal<
    IMempoolResultEntry | undefined
  > {
    return this.walletMempoolTransactionsSignal.asReadonly();
  }

  waitForSendingTransactionsToBeConfirmed(): Promise<void> {
    if (!this.transactionConfirmedPromise) {
      this.transactionConfirmedPromise = new Promise((resolve) => {
        this.transactionConfirmedResolve = resolve;
      });
    }

    if (
      this.walletMempoolTransactionsSignal() &&
      this.walletMempoolTransactionsSignal()!.sending.length == 0
    ) {
      this.transactionConfirmedResolve!();
    }

    return this.transactionConfirmedPromise;
  }
}
