import { signal } from '@angular/core';
import {
  RpcClient,
  UtxoContext,
  UtxoProcessor,
} from '../../../public/kaspa/kaspa';
import {
  BalanceData,
  BalanceEvent,
} from '../types/kaspa-network/balance-event.interface';
import { IMempoolResult } from '../types/kaspa-network/mempool-result.interface';
import { KaspaRpcErrorHandler } from './MempoolTransactionManager';

const WAIT_TIMEOUT = 20 * 1000;

export class UtxoProcessorManager {
  private processor: UtxoProcessor | undefined = undefined;
  private context: UtxoContext | undefined = undefined;

  private processorEventListenerPromise: Promise<unknown> | undefined =
    undefined;
  private processorEventListenerResolve: undefined | ((v?: any) => void) =
    undefined;
  private processorEventListenerReject: undefined | ((error: any) => void) =
    undefined;
  private processorEventListenerTimeout: undefined | NodeJS.Timeout = undefined;
  private processorEventListenerTimoutReached: boolean = false;
  private disposed = false;
  private disposal?: Promise<void>;

  private processorHandlerWithBind: (() => Promise<void>) | undefined =
    undefined;
  private balanceEventHandlerWithBind:
    ((event: any) => Promise<void>) | undefined = undefined;

  private walletBalanceStateSignal = signal<BalanceData | undefined>(undefined);

  private waitForOutgoingUtxoPromise: Promise<unknown> | undefined = undefined;
  private waitForOutgoingUtxoResolve: undefined | ((v?: any) => void) =
    undefined;
  private waitForOutgoingUtxoTimeout: undefined | NodeJS.Timeout = undefined;

  constructor(
    private readonly rpc: RpcClient,
    private readonly network: string,
    private readonly publicAddress: string,
    private readonly onRpcError?: KaspaRpcErrorHandler,
  ) {
    this.processorHandlerWithBind = this.processorEventListener.bind(this);
    this.balanceEventHandlerWithBind = this.balanceEventHandler.bind(this);

    this.processor = new UtxoProcessor({
      rpc: this.rpc,
      networkId: this.network,
    });

    this.context = new UtxoContext({ processor: this.processor });
  }

  async init() {
    await this.registerEventHandlers();
  }

  async getMempoolTransactionsByWalletAddress(
    walletAddress: string,
    includeOrphanPool: boolean = false,
    filterTransactionPool: boolean = false,
  ): Promise<IMempoolResult> {
    return (await this.rpc!.getMempoolEntriesByAddresses({
      addresses: [walletAddress],
      includeOrphanPool,
      filterTransactionPool,
    })) as any as IMempoolResult;
  }

  getContext(): UtxoContext | undefined {
    return this.context;
  }

  private async balanceEventHandler(event: BalanceEvent) {
    if (this.disposed) {
      return;
    }

    this.walletBalanceStateSignal.set(event.data.balance);

    if (
      this.waitForOutgoingUtxoPromise &&
      event.data.balance?.outgoing &&
      event.data.balance?.outgoing > 0
    ) {
      this.resolveAndClearWaitForOutgoingUtxoPromise!();
    }
  }

  private resolveAndClearWaitForOutgoingUtxoPromise() {
    if (!this.waitForOutgoingUtxoResolve) {
      return;
    }

    this.waitForOutgoingUtxoResolve!();

    clearTimeout(this.waitForOutgoingUtxoTimeout);
    this.waitForOutgoingUtxoPromise = undefined;
    this.waitForOutgoingUtxoResolve = undefined;
    this.waitForOutgoingUtxoTimeout = undefined;
  }

  private async processorEventListener() {
    if (this.disposed) {
      return;
    }

    if (this.processorEventListenerTimoutReached) {
      return;
    }

    clearTimeout(this.processorEventListenerTimeout);

    try {
      await this.runRpcOperation('utxoContext.clear', () =>
        this.context!.clear(),
      );
      if (this.disposed) return;
      await this.runRpcOperation('utxoContext.trackAddresses', () =>
        this.context!.trackAddresses([this.publicAddress]),
      );
      this.processorEventListenerResolve!();
    } catch (error) {
      this.processorEventListenerReject!(error);
    }
  }

  private async registerEventHandlers() {
    if (this.processorEventListenerPromise) {
      throw new Error('This object can be used only once');
    }

    await this.registerProcessor();
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.disposal ??= this.cleanup();
    return this.disposal;
  }

  private async cleanup(): Promise<void> {
    clearTimeout(this.processorEventListenerTimeout);
    if (this.waitForOutgoingUtxoPromise) {
      this.resolveAndClearWaitForOutgoingUtxoPromise();
    }
    try {
      await this.stopAndUnregisterProcessor();
    } finally {
      await this.context?.clear();
    }
  }

  private async registerProcessor() {
    this.processorEventListenerTimeout = setTimeout(() => {
      this.processorEventListenerTimoutReached = true;
      this.processorEventListenerReject?.(
        'Timeout on Transaction completion at registerProcessor()',
      );
      void this.dispose().catch((error) => {
        console.warn('Failed to clean up timed-out UTXO processor', error);
      });
    }, WAIT_TIMEOUT);

    this.processorEventListenerPromise = new Promise((resolve, reject) => {
      this.processorEventListenerResolve = resolve;
      this.processorEventListenerReject = reject;
    });

    this.processor!.addEventListener(
      'utxo-proc-start',
      this.processorHandlerWithBind!,
    );
    this.processor!.addEventListener(
      'balance',
      this.balanceEventHandlerWithBind!,
    );
    this.processor!.addEventListener(
      'pending',
      this.balanceEventHandlerWithBind!,
    );
    await this.runRpcOperation('utxoProcessor.start', () =>
      this.processor!.start(),
    );

    return await this.processorEventListenerPromise;
  }

  private async stopAndUnregisterProcessor() {
    if (!this.processor) {
      return;
    }

    if (this.processorHandlerWithBind) {
      this.processor.removeEventListener(
        'utxo-proc-start',
        this.processorHandlerWithBind,
      );
    }
    if (this.balanceEventHandlerWithBind) {
      this.processor.removeEventListener(
        'balance',
        this.balanceEventHandlerWithBind,
      );
      this.processor.removeEventListener(
        'pending',
        this.balanceEventHandlerWithBind,
      );
    }

    await this.processor.stop();
  }

  getUtxoBalanceStateSignal() {
    return this.walletBalanceStateSignal.asReadonly();
  }

  async waitForOutgoingUtxo() {
    this.waitForOutgoingUtxoPromise = new Promise((resolve) => {
      this.waitForOutgoingUtxoResolve = resolve;
    });

    this.waitForOutgoingUtxoTimeout = setTimeout(() => {
      this.resolveAndClearWaitForOutgoingUtxoPromise();
    }, WAIT_TIMEOUT);

    if (
      this.walletBalanceStateSignal() &&
      this.walletBalanceStateSignal()!.outgoing > 0n
    ) {
      this.resolveAndClearWaitForOutgoingUtxoPromise();
      return;
    }

    return await this.waitForOutgoingUtxoPromise;
  }

  private async runRpcOperation<T>(
    method: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw this.onRpcError?.(error, method, false) ?? error;
    }
  }
}
