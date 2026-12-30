import { Injectable, input, Signal, inject } from '@angular/core';
import {
  Address,
  addressFromScriptPublicKey,
  calculateTransactionFee,
  calculateTransactionMass,
  createInputSignature,
  createTransactions,
  FeeSource,
  ICreateTransactions,
  IFeeEstimate,
  IGeneratorSettingsObject,
  IGetUtxosByAddressesResponse,
  IPaymentOutput,
  IScriptPublicKey,
  ITransactionInput,
  ITransactionOutput,
  IUtxoEntry,
  kaspaToSompi,
  Opcodes,
  payToAddressScript,
  PendingTransaction,
  PrivateKey,
  ScriptBuilder,
  ScriptPublicKey,
  SighashType,
  signMessage,
  Transaction,
  UtxoEntryReference,
  XOnlyPublicKey,
} from '../../../../public/kaspa/kaspa';
import { RpcService } from './rpc.service';
import { KaspaNetworkConnectionManagerService } from './kaspa-network-connection-manager.service';
import { UtilsHelper } from '../utils.service';
import { TotalBalanceWithUtxosInterface } from '../../types/kaspa-network/total-balance-with-utxos.interface';
import { UtxoProcessorManager } from '../../classes/UtxoProcessorManager';
import { RpcConnectionStatus } from '../../types/kaspa-network/rpc-connection-status.enum';
import {
  ERROR_CODES,
  KasTransactionParams,
  ProtocolScriptDataAndAddress,
  ProtocolType,
} from '@kaspacom/wallet-messages';
import type { WalletPsktSignInput } from '../../types/wallet-action';
import {
  MAX_TRANSACTION_FEE,
  MINIMAL_AMOUNT_TO_SEND,
} from './kaspa-network-actions.service';
import { AppWallet, WalletDisposedError } from '../../classes/AppWallet';
import { CommitRevealActionTransactions } from '../../types/kaspa-network/commit-reveal-action-transactions.interface';
import { MempoolTransactionManager } from '../../classes/MempoolTransactionManager';
import { keccak256, TransactionRequest } from 'ethers';
import { EtherService } from '../etherium-services/ether.service';
import { KaspaWalletMnemonicActionsService } from './kaspa-wallet-mnemonic-actions.service';
import * as Sentry from '@sentry/angular';
import {
  annotateKaspaRpcError,
  getKaspaRpcErrorContext,
  isMalformedKaspaRpcResponseError,
} from '../../observability/kaspa-rpc-errors';

const MIN_TRANSACTION_FEE = 1817n;
export const SUBMIT_REVEAL_MIN_UTXO_AMOUNT = 300000000n;
export const MIN_FOR_SUBMIT_REVEAL_OUTPUT = 100000000n;
const REVEAL_WASM_FIX_AMOUNT = 25000n;

type DoTransactionOptions = {
  notifyCreatedTransactions?: (transactionId: string) => Promise<any>;
  specialSignTransactionFunc?: (
    transaction: PendingTransaction,
  ) => Promise<any>;
  additionalProtocolPaymentAmount?: bigint;
  minPriorityFeeFix?: bigint;
  priorityEntries?: IUtxoEntry[];
  sendAll?: boolean;
  estimateOnly?: boolean;
  changeWalletAddress?: string;
  revealScriptAddress?: string;
  waitForTransactionToBeConfirmed?: boolean;
  rbf?: boolean;
  payload?: any;
};

@Injectable({
  providedIn: 'root',
})
export class KaspaNetworkTransactionsManagerService {
  private readonly rpcService = inject(RpcService);
  private readonly connectionManager = inject(
    KaspaNetworkConnectionManagerService,
  );
  private readonly utils = inject(UtilsHelper);
  private readonly etherService = inject(EtherService);
  private readonly kaspaWalletMnemonicActionsService = inject(
    KaspaWalletMnemonicActionsService,
  );

  private readonly handleRpcError = (
    error: unknown,
    method: string,
    handled: boolean,
  ): Error => {
    const annotatedError = annotateKaspaRpcError(
      error,
      getKaspaRpcErrorContext(error) ?? {
        rpc_method: method,
        ...this.rpcService.getSafeRpcContext(),
      },
    );

    if (handled && isMalformedKaspaRpcResponseError(annotatedError)) {
      Sentry.captureException(annotatedError);
    }

    return annotatedError;
  };

  async connectAndDo<T>(
    fn: () => Promise<T>,
    attempts: number = Infinity,
    disposalSignal?: AbortSignal,
  ): Promise<T> {
    await this.utils.retryOnError(
      () => this.waitForConnection(disposalSignal),
      attempts,
      1000,
      false,
      () => disposalSignal?.aborted === true,
    );
    if (disposalSignal?.aborted) throw new WalletDisposedError();
    return await fn();
  }

  private async waitForConnection(disposalSignal?: AbortSignal): Promise<void> {
    if (!disposalSignal) return this.connectionManager.waitForConnection();
    if (disposalSignal.aborted) throw new WalletDisposedError();
    let onDisposed!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      onDisposed = () => reject(new WalletDisposedError());
      disposalSignal.addEventListener('abort', onDisposed, { once: true });
    });
    try {
      // Cancel only this waiter. The RPC connection belongs to other wallets too.
      await Promise.race([
        this.connectionManager.waitForConnection(),
        canceled,
      ]);
    } finally {
      disposalSignal.removeEventListener('abort', onDisposed);
    }
  }

  getConnectionStatusSignal(): Signal<RpcConnectionStatus> {
    return this.connectionManager.getConnectionStatusSignal();
  }

  private toUint8Array(data: string): Uint8Array {
    return new TextEncoder().encode(data);
  }

  createGenericScriptFromString(
    scriptType: ProtocolType | string,
    dataString: string,
    walletAddress: string,
  ): ProtocolScriptDataAndAddress {
    const address = new Address(walletAddress);

    const buf = this.toUint8Array(dataString);

    const script = new ScriptBuilder()
      .addData(XOnlyPublicKey.fromAddress(address).toString())
      .addOp(Opcodes.OpCheckSig)
      .addOp(Opcodes.OpFalse)
      .addOp(Opcodes.OpIf)
      .addData(this.toUint8Array(scriptType))
      .addI64(0n)
      .addData(buf)
      .addOp(Opcodes.OpEndIf);

    const scriptAddress = addressFromScriptPublicKey(
      script.createPayToScriptHashScript(),
      this.rpcService.getNetwork(),
    );

    return {
      scriptAddress: scriptAddress!.toString(),
      scriptData: script.toString(),
    };
  }

  async initUtxoProcessorManager(
    address: string,
    disposalSignal?: AbortSignal,
  ): Promise<UtxoProcessorManager> {
    return await this.connectAndDo(async () => {
      const utxoProcessonManager = new UtxoProcessorManager(
        this.rpcService.getRpc()!,
        this.rpcService.getNetwork(),
        address,
        this.handleRpcError,
      );

      try {
        await utxoProcessonManager.init();
      } catch (error) {
        try {
          await utxoProcessonManager.dispose();
        } catch (cleanupError) {
          console.warn('Failed to clean up UTXO initialization', cleanupError);
        }
        throw this.handleRpcError(error, 'utxoManager.init', true);
      }

      return utxoProcessonManager;
    }, Infinity, disposalSignal);
  }

  async initMempoolTransactionManager(address: string, disposalSignal?: AbortSignal) {
    return await this.connectAndDo(async () => {
      const mempoolManager = new MempoolTransactionManager(
        this.rpcService.getRpc()!,
        address,
        this.handleRpcError,
      );

      try {
        await mempoolManager.init();
      } catch (error) {
        try {
          await mempoolManager.dispose();
        } catch (cleanupError) {
          console.warn(
            'Failed to clean up mempool initialization',
            cleanupError,
          );
        }
        throw this.handleRpcError(error, 'mempoolManager.init', true);
      }

      return mempoolManager;
    }, Infinity, disposalSignal);
  }

  // ================================================================
  // DO TRANSACTIONS WITH UTXOS PROCESSOR
  // ================================================================

  private async doTransactionWithUtxoProcessor(
    utxoProcessonManager: UtxoProcessorManager,
    privateKey: PrivateKey,
    priorityFee: bigint,
    outputs: IPaymentOutput[],
    additionalOptions: DoTransactionOptions = {},
  ): Promise<{
    success: boolean;
    errorCode?: number;
    result?: ICreateTransactions;
  }> {
    const additionalProtocolPaymentAmount =
      additionalOptions.additionalProtocolPaymentAmount || 0n;
    const sendAll = additionalOptions.sendAll || false;
    let totalPaymentsAmount = outputs.reduce(
      (previousValue, currentValue) => previousValue + currentValue.amount,
      0n,
    );

    let priorityEntriesSum = additionalOptions.priorityEntries
      ? additionalOptions.priorityEntries.reduce(
          (previousValue, currentValue) => previousValue + currentValue.amount,
          0n,
        )
      : 0n;

    return await this.connectAndDo<{
      success: boolean;
      errorCode?: number;
      result?: ICreateTransactions;
    }>(async () => {
      const context = utxoProcessonManager.getContext()!;

      if (sendAll) {
        const remeaingAmountToSend =
          context.balance!.mature - (totalPaymentsAmount - outputs[0].amount);

        if (remeaingAmountToSend <= MINIMAL_AMOUNT_TO_SEND) {
          return {
            success: false,
            errorCode: ERROR_CODES.WALLET_ACTION.INSUFFICIENT_BALANCE,
          };
        }

        outputs[0].amount = remeaingAmountToSend;
        totalPaymentsAmount = outputs.reduce(
          (previousValue, currentValue) => previousValue + currentValue.amount,
          0n,
        );
      } else {
        if (
          (context.balance!.mature || 0n) + priorityEntriesSum <
          totalPaymentsAmount
        ) {
          return {
            success: false,
            errorCode: ERROR_CODES.WALLET_ACTION.INSUFFICIENT_BALANCE,
          };
        }
      }

      let finalPriorityFee = priorityFee;

      if (
        additionalOptions.minPriorityFeeFix &&
        finalPriorityFee < additionalOptions.minPriorityFeeFix
      ) {
        finalPriorityFee = additionalOptions.minPriorityFeeFix;
      }

      if (additionalProtocolPaymentAmount > finalPriorityFee) {
        finalPriorityFee = additionalProtocolPaymentAmount;
      }

      const baseTransactionData: IGeneratorSettingsObject = {
        priorityEntries: additionalOptions.priorityEntries || [],
        entries: additionalOptions.revealScriptAddress ? [] : context,
        outputs,
        changeAddress:
          additionalOptions.changeWalletAddress ||
          this.kaspaWalletMnemonicActionsService.convertPrivateKeyToAddress(
            privateKey.toString(),
          ),
        priorityFee: {
          amount: finalPriorityFee,
          source: sendAll ? FeeSource.ReceiverPays : FeeSource.SenderPays,
        },
        networkId: this.rpcService.getNetwork(),
        payload: additionalOptions.payload,
      };

      if (
        (context.balance!.mature || 0n) + priorityEntriesSum <
          totalPaymentsAmount ||
        (outputs.length && outputs[0].amount <= MINIMAL_AMOUNT_TO_SEND)
      ) {
        return {
          success: false,
          errorCode: ERROR_CODES.WALLET_ACTION.INSUFFICIENT_BALANCE,
        };
      }

      const currentTransactions = await this.utils.retryOnError(async () => {
        return await createTransactions(baseTransactionData);
      });

      console.log(
        'current transaction amount',
        currentTransactions.transactions.length,
      );
      console.log('current transaction summry', currentTransactions.summary);

      if (additionalOptions.estimateOnly) {
        return {
          success: true,
          result: currentTransactions,
        };
      }

      if (additionalOptions.notifyCreatedTransactions) {
        await additionalOptions.notifyCreatedTransactions(
          currentTransactions.summary.finalTransactionId!,
        );
      }

      const transactionsLeftToSend: PendingTransaction[] = [
        ...currentTransactions.transactions,
      ];

      while (transactionsLeftToSend.length > 0) {
        const transaction = transactionsLeftToSend[0];
        const isFinalTransaction = transactionsLeftToSend.length == 1;

        if (
          additionalOptions.specialSignTransactionFunc &&
          isFinalTransaction
        ) {
          await additionalOptions.specialSignTransactionFunc(transaction);
        } else {
          transaction.sign([privateKey]);
        }

        await this.connectAndDo(async () => {
          if (additionalOptions.rbf) {
            await this.rpcService.getRpc()!.submitTransactionReplacement({
              transaction: Transaction.deserializeFromSafeJSON(
                transaction.serializeToSafeJSON(),
              ),
            });
          } else {
            await transaction.submit(this.rpcService.getRpc()!);
          }

          transactionsLeftToSend.shift();
        });

        if (additionalOptions.waitForTransactionToBeConfirmed) {
          const mempoolTransactionManager = new MempoolTransactionManager(
            this.rpcService.getRpc()!,
            additionalOptions.revealScriptAddress ||
              this.kaspaWalletMnemonicActionsService.convertPrivateKeyToAddress(
                privateKey.toString(),
              ),
          );

          try {
            await mempoolTransactionManager.init();

            await mempoolTransactionManager.waitForSendingTransactionsToBeConfirmed();
          } catch (err) {
            console.error('Failed to wait for transaction', err);
          } finally {
            await mempoolTransactionManager.dispose();
          }
        }
      }

      return {
        success: true,
        result: currentTransactions,
      };
    });
  }

  private async doProtocolCommitTransactionWithUtxoProcessor(
    wallet: AppWallet,
    operationScript: ProtocolScriptDataAndAddress,
    maxPriorityFee: bigint = 0n,
    baseTransactionAmount = SUBMIT_REVEAL_MIN_UTXO_AMOUNT,
    transactionOptions: DoTransactionOptions = {},
  ) {
    // Ensure wallet has utxo processor manager initialized
    const utxoProcessorManager = wallet.getUtxoProcessorManager();
    if (!utxoProcessorManager) {
      console.error('UtxoProcessorManager is not initialized for wallet');
      return {
        success: false,
        errorCode: 500, // Internal server error
      };
    }

    const outputs = [
      {
        address: operationScript.scriptAddress,
        amount: baseTransactionAmount,
      },
    ];

    return await this.doTransactionWithUtxoProcessor(
      utxoProcessorManager,
      wallet.getPrivateKey(),
      maxPriorityFee,
      outputs,
      transactionOptions,
    );
  }

  private async doProtocolRevealTransactionWithUtxoProcessor(
    wallet: AppWallet,
    operationScript: ProtocolScriptDataAndAddress,
    maxPriorityFee: bigint = 0n,
    commitUtxoTransactionId?: string,
    additionalOutputs: { address: string; amount: bigint }[] = [],
    transactionOptions: DoTransactionOptions = {},
  ) {
    if (!transactionOptions.estimateOnly) {
      await wallet.waitForWalletToBeReadyForTransactions({
        finishingDispatchedAction: true,
      });
    }

    const commitUtxos = await this.connectAndDo<IGetUtxosByAddressesResponse>(
      async () => {
        return await this.rpcService.getRpc()!.getUtxosByAddresses({
          addresses: [operationScript.scriptAddress.toString()],
        });
      },
    );

    let entry: UtxoEntryReference | undefined = commitUtxos.entries[0];

    if (commitUtxoTransactionId) {
      entry = commitUtxos.entries.find(
        (entry) => entry.outpoint.transactionId === commitUtxoTransactionId,
      );
    }

    if (!entry) {
      throw new Error(
        `Reveal-only commit UTXO not found. The listing commit may already be spent or is not available at the derived script address. commitTransactionId: ${commitUtxoTransactionId || 'not provided'}, scriptAddress: ${operationScript.scriptAddress}, walletAddress: ${wallet.getAddress()}`,
      );
    }

    const priorityEntries = [entry];

    const specialSignTransactionFunc = async (
      transaction: PendingTransaction,
    ) => {
      transaction.sign([wallet.getPrivateKey()], false);
      const ourOutput = transaction.transaction.inputs.findIndex(
        (input) => input.signatureScript === '',
      );

      if (ourOutput !== -1) {
        const signature = await transaction.createInputSignature(
          ourOutput,
          wallet.getPrivateKey(),
        );

        transaction.fillInput(
          ourOutput,
          ScriptBuilder.fromScript(
            operationScript.scriptData,
          ).encodePayToScriptHashSignatureScript(signature),
        );
      }
    };

    const outputs = additionalOutputs || [];

    const transactionOptionsToSend: DoTransactionOptions = {
      specialSignTransactionFunc,
      priorityEntries,
      revealScriptAddress: operationScript.scriptAddress,

      ...(transactionOptions || {}),
    };

    // Ensure wallet has utxo processor manager initialized
    const utxoProcessorManager = wallet.getUtxoProcessorManager();
    if (!utxoProcessorManager) {
      console.error('UtxoProcessorManager is not initialized for wallet');
      return {
        success: false,
        errorCode: 500, // Internal server error
      };
    }

    return await this.doTransactionWithUtxoProcessor(
      utxoProcessorManager,
      wallet.getPrivateKey(),
      maxPriorityFee,
      outputs,
      transactionOptionsToSend,
    );
  }

  async doEtherSigningTransaction(
    wallet: AppWallet,
    priorityFee: bigint,
    transactionOptions: TransactionRequest,
    kaspaTransactionParams: KasTransactionParams,
    submitTransaction: boolean = false,
    sendToL1: boolean = false,
    estimateOnly: boolean = false,
    notifyCreatedTransactions?: (transactionId: string) => Promise<any>,
    rbf?: boolean,
  ): Promise<{
    success: boolean;
    errorCode?: number;
    result?: {
      transaction?: ICreateTransactions;
      signedTransactionString: string;
      signedTransactionHash: string;
    };
  }> {
    const l2Wallet = await wallet.getL2Wallet();

    if (!l2Wallet) {
      return {
        success: false,
        errorCode: ERROR_CODES.WALLET_ACTION.WALLET_NOT_SELECTED,
      };
    }

    const l2Transaction = await this.etherService.createTransactionAndPopulate(
      transactionOptions,
      l2Wallet,
    );

    const signedTransactionString = await this.etherService.signTransaction(
      l2Transaction,
      l2Wallet,
    );
    const signedTransactionHash = keccak256(signedTransactionString);

    if (!submitTransaction) {
      return {
        success: true,
        result: { signedTransactionString, signedTransactionHash },
      };
    }

    if (!sendToL1) {
      const transactionHash = await this.etherService.sendTransactionToL2(
        wallet.getL2Provider()!,
        signedTransactionString,
      );
      return {
        success: true,
        result: {
          signedTransactionString,
          signedTransactionHash: transactionHash,
        },
      };
    }

    const payload = this.etherService.encodeTransactionPayload(
      signedTransactionString,
    );

    const payments =
      kaspaTransactionParams?.outputs?.map((output) => ({
        address: output.address,
        amount: output.amount,
      })) || [];

    // Ensure wallet has utxo processor manager initialized
    const utxoProcessorManager = wallet.getUtxoProcessorManager();
    if (!utxoProcessorManager) {
      console.error('UtxoProcessorManager is not initialized for wallet');
      return {
        success: false,
        errorCode: 500, // Internal server error
      };
    }

    const result = await this.doTransactionWithUtxoProcessor(
      utxoProcessorManager,
      wallet.getPrivateKey(),
      priorityFee,
      payments,
      {
        notifyCreatedTransactions,
        estimateOnly,
        rbf,
        payload,
      },
    );

    return {
      success: result.success,
      errorCode: result.errorCode,
      result: {
        transaction: result.result,
        signedTransactionString,
        signedTransactionHash,
      },
    };
  }

  async doKaspaTransferTransactionWithUtxoProcessor(
    wallet: AppWallet,
    payments: IPaymentOutput[],
    priorityFee: bigint,
    sendAll = false, // Sends all the remains to the first payment
    notifyCreatedTransactions?: (transactionId: string) => Promise<any>,
    estimateOnly: boolean = false,
    rbf?: boolean,
    payload?: Uint8Array,
  ): Promise<{
    success: boolean;
    errorCode?: number;
    result?: ICreateTransactions;
  }> {
    // Ensure wallet has utxo processor manager initialized
    const utxoProcessorManager = wallet.getUtxoProcessorManager();
    if (!utxoProcessorManager) {
      console.error('UtxoProcessorManager is not initialized for wallet');
      return {
        success: false,
        errorCode: 500, // Internal server error
      };
    }

    return await this.doTransactionWithUtxoProcessor(
      utxoProcessorManager,
      wallet.getPrivateKey(),
      priorityFee,
      payments,
      {
        notifyCreatedTransactions,
        sendAll,
        estimateOnly,
        rbf,
        payload: payload,
      },
    );
  }

  public async doCommitRevealActionTransactionsAndNotifyWithUtxoProcessor(
    wallet: AppWallet,
    opertaionProtocol: ProtocolType | string,
    operationData: string,
    operationCost: bigint,
    maxPriorityFee: bigint,
    alreadyFinishedTransactions: Partial<CommitRevealActionTransactions>,
    notifyUpdate: (
      result: Partial<CommitRevealActionTransactions>,
    ) => Promise<void>,
    baseTransactionOptions?: DoTransactionOptions,
    additionalRevealOutputs?: { address: string; amount: bigint }[],
    revealTransactioAdditionalOptions?: DoTransactionOptions,
    commitTransactionAdditionalOptions?: DoTransactionOptions,
  ): Promise<{
    success: boolean;
    errorCode?: number;
    result?: {
      commit?: string;
      commitMass?: bigint[];
      reveal?: string;
      revealMass?: bigint[];
    };
  }> {
    const holderWalletPublicAddress = wallet.getAddress();
    const operationScript = await this.createGenericScriptFromString(
      opertaionProtocol,
      operationData,
      holderWalletPublicAddress,
    );

    const commitOptions: DoTransactionOptions = {
      notifyCreatedTransactions: async (transactionId) => {
        resultTransactions.commitTransactionId = transactionId;
        await notifyUpdate({ ...resultTransactions });
      },
      waitForTransactionToBeConfirmed: true,
      ...(baseTransactionOptions || {}),
      ...(commitTransactionAdditionalOptions || {}),
    };

    const minimalOperationCost =
      operationCost < MIN_TRANSACTION_FEE ? MIN_TRANSACTION_FEE : operationCost;

    const revealOptions: DoTransactionOptions = {
      notifyCreatedTransactions: async (transactionId) => {
        resultTransactions.revealTransactionId = transactionId;
        await notifyUpdate({ ...resultTransactions });
      },
      additionalProtocolPaymentAmount: minimalOperationCost,
      minPriorityFeeFix: REVEAL_WASM_FIX_AMOUNT,
      ...(baseTransactionOptions || {}),
      ...(revealTransactioAdditionalOptions || {}),
    };

    const resultTransactions = { ...alreadyFinishedTransactions };

    const totalOutputsAmount =
      additionalRevealOutputs?.reduce(
        (previousValue, currentValue) => previousValue + currentValue.amount,
        0n,
      ) || 0n;

    let commitTransactionId = resultTransactions.commitTransactionId;

    return await this.connectAndDo<{
      success: boolean;
      errorCode?: number;
      result?: {
        commit?: string;
        commitMass?: bigint[];
        reveal?: string;
        revealMass?: bigint[];
      };
    }>(async () => {
      if (!resultTransactions.commitTransactionId) {
        const walletBalance = await this.getWalletTotalBalanceAndUtxos(
          holderWalletPublicAddress,
        );

        const totalWalletAmountAtStart = walletBalance.totalBalance;

        if (
          totalWalletAmountAtStart < operationCost + totalOutputsAmount ||
          totalWalletAmountAtStart <
            SUBMIT_REVEAL_MIN_UTXO_AMOUNT + totalOutputsAmount
        ) {
          throw new Error('Not enough wallet balance');
        }

        let baseTransactionAmount =
          SUBMIT_REVEAL_MIN_UTXO_AMOUNT - operationCost >
          MIN_FOR_SUBMIT_REVEAL_OUTPUT
            ? SUBMIT_REVEAL_MIN_UTXO_AMOUNT
            : operationCost + SUBMIT_REVEAL_MIN_UTXO_AMOUNT;

        baseTransactionAmount += totalOutputsAmount;

        const commitTransactionResult =
          await this.doProtocolCommitTransactionWithUtxoProcessor(
            wallet,
            operationScript,
            maxPriorityFee,
            baseTransactionAmount,
            commitOptions,
          );

        if (!commitTransactionResult.success) {
          return {
            success: false,
            errorCode: commitTransactionResult.errorCode,
          };
        }

        if (commitOptions.estimateOnly) {
          return {
            success: true,
            result: {
              commit:
                commitTransactionResult.result?.summary.finalTransactionId,
              commitMass: commitTransactionResult.result?.transactions.map(
                (t) => t.mass,
              ),
            },
          };
        }

        commitTransactionId =
          commitTransactionResult.result?.summary.finalTransactionId;
      }

      let revealTransactionId = resultTransactions.revealTransactionId;

      if (!resultTransactions.revealTransactionId) {
        const revealTransactionResult =
          await this.doProtocolRevealTransactionWithUtxoProcessor(
            wallet,
            operationScript,
            maxPriorityFee,
            commitTransactionId,
            additionalRevealOutputs,
            revealOptions,
          );

        if (!revealTransactionResult.success) {
          return {
            success: false,
            errorCode: revealTransactionResult.errorCode,
            result: {
              commit: commitTransactionId,
            },
          };
        }

        if (commitOptions.estimateOnly) {
          return {
            success: true,
            result: {
              reveal:
                revealTransactionResult.result?.summary.finalTransactionId,
              revealMass: revealTransactionResult.result?.transactions.map(
                (t) => t.mass + REVEAL_WASM_FIX_AMOUNT / 100n,
              ),
            },
          };
        }

        revealTransactionId =
          revealTransactionResult.result?.summary.finalTransactionId;
      }

      return {
        success: true,
        result: {
          commit: commitTransactionId,
          reveal: revealTransactionId,
        },
      };
    });
  }

  async createPsktTransactionForRevealOperation(
    wallet: AppWallet,
    script: ProtocolScriptDataAndAddress,
    unxoEntryTransactionId: string,
    outputs?: {
      address: string;
      amount: bigint;
    }[],
  ): Promise<Transaction> {
    let entry: UtxoEntryReference | undefined = undefined;

    const revealUTXOs = await this.connectAndDo<IGetUtxosByAddressesResponse>(
      async () => {
        return await this.rpcService.getRpc()!.getUtxosByAddresses({
          addresses: [script.scriptAddress],
        });
      },
    );

    if (unxoEntryTransactionId) {
      entry = revealUTXOs.entries.find(
        (entry) => entry.outpoint.transactionId === unxoEntryTransactionId,
      );
    }

    if (!entry) {
      throw new Error('Utxo entry not found, please check your inputs');
    }

    const inputs: ITransactionInput[] = [
      {
        previousOutpoint: entry!.outpoint,
        utxo: entry!,
        sequence: 0n,
        sigOpCount: 1,
      },
    ];

    const transactionOutputs: ITransactionOutput[] =
      outputs?.map((output) => ({
        scriptPublicKey: payToAddressScript(output.address),
        value: output.amount,
      })) || [];

    if (transactionOutputs[0]) {
      transactionOutputs[0].value += entry!.amount;
    }

    let transaction = new Transaction({
      version: 0,
      lockTime: 0n,
      inputs,
      outputs: transactionOutputs,
      subnetworkId: '0000000000000000000000000000000000000000',
      gas: 0n,
      payload: '',
    });

    const signature = createInputSignature(
      transaction,
      0,
      wallet.getPrivateKey(),
      SighashType.SingleAnyOneCanPay,
    );

    transaction.inputs[0].signatureScript = ScriptBuilder.fromScript(
      script.scriptData,
    ).encodePayToScriptHashSignatureScript(signature);

    return transaction;
  }

  async signPsktTransaction(
    wallet: AppWallet,
    transactionJson: string,
    priorityFee: bigint = 0n,
    submitTransaction: boolean = false,
    signOnly: boolean = false,
    signInputs?: WalletPsktSignInput[],
  ): Promise<{
    psktTransaction: string;
    transactionId?: string;
    transactionFee?: bigint;
    transactionMass?: bigint;
  }> {
    const transaction = Transaction.deserializeFromSafeJSON(transactionJson);

    if (signOnly) {
      const inputsToSign =
        signInputs ?? this.getWalletOwnedPsktSignInputs(transaction, wallet);

      for (const input of inputsToSign) {
        const i = input.index;

        if (!transaction.inputs[i].signatureScript) {
          const signature = createInputSignature(
            transaction,
            i,
            wallet.getPrivateKey(),
            (input.sighashType ?? SighashType.All) as SighashType,
          );

          transaction.inputs[i].signatureScript = signature;
        }
      }

      const result: {
        psktTransaction: string;
        transactionFee?: bigint;
        transactionMass?: bigint;
        transactionId?: string;
      } = {
        psktTransaction: transaction.serializeToSafeJSON(),
      };

      if (submitTransaction) {
        const transactionResult = await this.rpcService
          .getRpc()!
          .submitTransaction({ transaction });

        result.transactionId = transactionResult.transactionId;
      }

      return result;
    }

    return await this.connectAndDo(async () => {
      const totalOutputs = transaction.outputs.reduce(
        (total, output) => total + output.value,
        0n,
      );
      const totalRequiredOutputs =
        totalOutputs +
        priorityFee +
        MINIMAL_AMOUNT_TO_SEND +
        MAX_TRANSACTION_FEE;

      let utxos = wallet.getBalanceSignal()()
        ? [...wallet.getBalanceSignal()()!.utxoEntries]
        : [];

      if (!utxos) {
        throw new Error('No utxos found');
      }

      utxos = utxos.sort((a, b) => Number(b.amount - a.amount));

      const utxosToUse = [];
      let utxosSum = 0n;

      while (utxosSum < totalRequiredOutputs && utxos.length > 0) {
        const utxo = utxos.shift()!;
        utxosToUse.push(utxo);
        utxosSum += utxo.amount;
      }

      if (utxosSum < totalRequiredOutputs) {
        throw new Error('Not enough utxos to complete transaction');
      }

      const buyerInputs: ITransactionInput[] = utxosToUse.map((utxo) => ({
        previousOutpoint: utxo.outpoint,
        utxo: utxo,
        sequence: 0n,
        sigOpCount: 1,
        // computeBudget: 10,
      }));

      let index = transaction.inputs.length;

      transaction.inputs = [...transaction.inputs, ...buyerInputs];

      const totalInputsAmount = transaction.inputs.reduce(
        (total, input) => total + input.utxo!.amount,
        0n,
      );

      const totalOutputsAmount = transaction.outputs.reduce(
        (total, output) => total + output.value,
        0n,
      );

      const change = totalInputsAmount - totalOutputsAmount;

      if (change <= MINIMAL_AMOUNT_TO_SEND) {
        throw new Error('NOT ENOUGH CHANGE');
      }

      const feePayerIndex = 1;

      transaction.outputs = [
        transaction.outputs[0],
        {
          scriptPublicKey: payToAddressScript(wallet.getAddress()),
          value: change,
        },
        ...transaction.outputs.slice(1),
      ];

      const transactionFee =
        calculateTransactionFee(this.rpcService.getNetwork(), transaction) ||
        kaspaToSompi('0.01');

      const transactionMass = calculateTransactionMass(
        this.rpcService.getNetwork(),
        transaction,
      );

      if (!transactionFee) {
        throw new Error('Transaction fee not calculated');
      }

      const totalFees = transactionFee + priorityFee;

      transaction.outputs[feePayerIndex].value -= totalFees;

      if (transaction.outputs[feePayerIndex].value < MINIMAL_AMOUNT_TO_SEND) {
        throw new Error('NOT ENOUGH CHANGE');
      }

      if (signInputs?.length) {
        for (const input of signInputs) {
          if (!transaction.inputs[input.index].signatureScript) {
            const signature = createInputSignature(
              transaction,
              input.index,
              wallet.getPrivateKey(),
              (input.sighashType ?? SighashType.All) as SighashType,
            );

            transaction.inputs[input.index].signatureScript = signature;
          }
        }
      }

      for (let i = index; i < transaction.inputs.length; i++) {
        const signature = createInputSignature(
          transaction,
          index,
          wallet.getPrivateKey(),
          SighashType.All,
        );

        transaction.inputs[i].signatureScript = signature;
      }

      // Validation (IMPORTANT!)
      const inputsSum = transaction.inputs.reduce(
        (sum, input) => sum + input.utxo!.amount,
        0n,
      );
      const outputsSum = transaction.outputs.reduce(
        (sum, output) => sum + output.value,
        0n,
      );

      if (inputsSum !== outputsSum + totalFees) {
        console.error('Inputs and outputs sums are not equal', {
          inputsSum,
          outputsSum,
          totalFees,
        });
        throw Error('Inputs and outputs sums are not equal');
      }

      const result: {
        psktTransaction: string;
        transactionFee?: bigint;
        transactionMass?: bigint;
        transactionId?: string;
      } = {
        psktTransaction: transaction.serializeToSafeJSON(),
        transactionFee: transactionFee,
        transactionMass,
      };

      if (submitTransaction) {
        const transactionResult = await this.rpcService
          .getRpc()!
          .submitTransaction({ transaction });

        result.transactionId = transactionResult.transactionId;
      }

      return result;
    });
  }

  //   // ================================================================
  //   // OTHER
  //   // ================================================================

  private getWalletOwnedPsktSignInputs(
    transaction: Transaction,
    wallet: AppWallet,
  ): WalletPsktSignInput[] {
    return transaction.inputs.reduce<WalletPsktSignInput[]>(
      (inputsToSign, input, index) => {
        const utxoAddress =
          (input.utxo as { address?: string } | undefined)?.address ||
          this.getWalletAddressFromScriptPublicKey(input.utxo!.scriptPublicKey);

        if (utxoAddress === wallet.getAddress()) {
          inputsToSign.push({ index });
        }

        return inputsToSign;
      },
      [],
    );
  }

  async getEstimateFeeRates(): Promise<IFeeEstimate> {
    const fees = await this.rpcService.getRpc()!.getFeeEstimate({});

    return fees.estimate;
  }

  async getWalletTotalBalanceAndUtxos(
    address: string,
  ): Promise<TotalBalanceWithUtxosInterface> {
    const utxoEntries = await this.getWalletUtxos(address);

    return {
      totalBalance: utxoEntries.reduce((acc, curr) => acc + curr.amount, 0n),
      utxoEntries: utxoEntries,
    };
  }

  async getWalletUtxos(address: string): Promise<UtxoEntryReference[]> {
    return await this.connectAndDo(async () => {
      let utxos: IGetUtxosByAddressesResponse;
      try {
        utxos = await this.rpcService.getRpc()!.getUtxosByAddresses({
          addresses: [address],
        });
      } catch (error) {
        const annotatedError = this.handleRpcError(
          error,
          'getUtxosByAddresses',
          true,
        );
        throw annotatedError;
      }

      return utxos.entries;
    });
  }

  getWalletAddressFromScriptPublicKey(
    scriptPublicKey: string | IScriptPublicKey | ScriptPublicKey,
  ): string {
    const result = addressFromScriptPublicKey(
      scriptPublicKey as any,
      this.rpcService.getNetwork(),
    );

    if (!result) {
      throw new Error('Invalid script public key');
    }

    const address = result.toString();

    if (this.utils.isNullOrEmptyString(address)) {
      throw new Error('Invalid script public key');
    }

    return address;
  }

  signMessage(
    privateKey: PrivateKey,
    message: string,
  ): {
    signedMessage: string;
    publickey: string;
  } {
    return {
      signedMessage: signMessage({
        message,
        privateKey: privateKey,
      }),
      publickey: privateKey.toPublicKey().toString(),
    };
  }
}
