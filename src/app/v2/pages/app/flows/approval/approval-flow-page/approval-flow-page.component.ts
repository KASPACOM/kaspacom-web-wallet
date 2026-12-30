import {
  Component,
  computed,
  inject,
  linkedSignal,
  WritableSignal,
  OnDestroy,
  OnInit,
} from '@angular/core';

import { KcButtonComponent, KcIconComponent } from '@kaspacom/ui-kit';
import { CheckboxInputComponent } from '../../../../../shared/ui/input/checkbox/checkbox-input/checkbox-input.component';
import { PriorityFeeSelectionComponent } from '../../../../../../components/wallet-actions-reviews/priority-fee-selection/priority-fee-selection.component';
import {
  ApprovalFlowService,
  ApprovalFlowState,
  L2PriorityInfo,
} from '../../../../../services/approval-flow.service';
import { WalletService } from '../../../../../../services/wallet.service';
import { ReviewActionDataService } from '../../../../../../services/action-info-services/review-action-data.service';
import { WalletActionType } from '../../../../../../types/wallet-action';
import {
  areRequiredAcknowledgementsAccepted,
  InputFieldType,
} from '../../../../../../types/action-display.type';
import {
  EIP1193RequestPayload,
  EIP1193RequestType,
} from '@kaspacom/wallet-messages';
import { ApprovalSuccessPageComponent } from './components/approval-success-page.component';
import { ApprovalLoadingPageComponent } from './components/approval-loading-page.component';
import { L2PriorityFeeSelectionComponent } from '../../../../../../components/wallet-actions-reviews/l2-priority-fee-selection/l2-priority-fee-selection.component';
import { SwapApprovalComponent } from './components/swap-approval.component';
import { SwapContextService } from '../../../../../services/swap-context.service';

@Component({
  selector: 'app-approval-flow-page',
  imports: [
    KcButtonComponent,
    KcIconComponent,
    CheckboxInputComponent,
    PriorityFeeSelectionComponent,
    L2PriorityFeeSelectionComponent,
    ApprovalSuccessPageComponent,
    ApprovalLoadingPageComponent,
    SwapApprovalComponent,
  ],
  templateUrl: './approval-flow-page.component.html',
  styleUrl: './approval-flow-page.component.scss',
})
export class ApprovalFlowPageComponent implements OnInit, OnDestroy {
  public approvalFlowService = inject(ApprovalFlowService);
  private walletService = inject(WalletService);
  private reviewActionDataService = inject(ReviewActionDataService);
  private swapContextService = inject(SwapContextService);

  // Expose enums for template
  WalletActionType = WalletActionType;
  InputFieldType = InputFieldType;
  ApprovalFlowState = ApprovalFlowState;

  // Computed properties
  approvalConfig = computed(() =>
    this.approvalFlowService.currentApprovalConfig(),
  );
  wallet = computed(() => this.walletService.getCurrentWallet()!);
  currentState = computed(() => this.approvalFlowService.currentState());

  // Swap context detection
  swapContext = computed(() => this.swapContextService.getSwapContext());
  isSwapTransaction = computed(() => this.swapContextService.hasSwapContext());

  actionDisplay = computed(() => {
    const config = this.approvalConfig();
    if (!config) return undefined;
    return this.reviewActionDataService.getActionDisplay(
      config.action,
      this.wallet(),
    );
  });

  isActionHasPriorityFee = computed(() => {
    const config = this.approvalConfig();
    if (!config) return false;

    if (
      [
        WalletActionType.SIGN_MESSAGE,
        WalletActionType.APPROVE_COMMUNICATION_APP,
        WalletActionType.COVENANT_COMPLETE_PARTIAL,
      ].includes(config.action.type)
    ) {
      return false;
    }

    if (
      config.action.type === WalletActionType.SIGN_PSKT_TRANSACTION &&
      config.action.data.dotkTransfer
    ) {
      return false;
    }

    if (config.action.type === WalletActionType.EIP1193_PROVIDER_REQUEST) {
      const actionData = config.action
        .data as EIP1193RequestPayload<EIP1193RequestType>;
      if (actionData.method != EIP1193RequestType.KAS_SEND_TRANSACTION) {
        return false;
      }
    }

    return true;
  });

  isActionHasL2PriorityFee = computed(() => {
    const config = this.approvalConfig();
    if (!config) return false;
    if (config.action.type !== WalletActionType.EIP1193_PROVIDER_REQUEST)
      return false;

    const actionData = config.action
      .data as EIP1193RequestPayload<EIP1193RequestType>;

    return [
      EIP1193RequestType.KAS_SEND_TRANSACTION,
      EIP1193RequestType.SEND_TRANSACTION,
    ].includes(actionData.method);
  });

  isL2PriorityFieldsHasBeenFilled = computed(() => {
    return (
      this.currentL2PriorityFee() &&
      this.currentL2PriorityFee()?.baseFee !== undefined &&
      this.currentL2PriorityFee()?.priorityFee !== undefined &&
      this.currentL2PriorityFee()?.gasLimit !== undefined
    );
  });

  private approvalInstanceId = computed(() => this.approvalConfig()?.instanceId);

  // Form state belongs to one approval, and survives progress updates only.
  protected currentPriorityFee: WritableSignal<bigint | undefined> =
    linkedSignal({
      source: this.approvalInstanceId,
      computation: (): bigint | undefined => undefined,
    });
  protected currentL2PriorityFee: WritableSignal<
    Partial<L2PriorityInfo> | undefined
  > = linkedSignal({
    source: this.approvalInstanceId,
    computation: (): Partial<L2PriorityInfo> | undefined => undefined,
  });
  protected additionalParams = linkedSignal({
    source: this.approvalInstanceId,
    computation: (): Partial<Record<string, boolean>> => ({}),
  });
  protected isLoading = linkedSignal({
    source: this.approvalInstanceId,
    computation: () => false,
  });

  isAvailableForApproval = computed(() => {
    if (this.isLoading()) {
      return false;
    }

    if (
      this.isActionHasPriorityFee() &&
      this.currentPriorityFee() === undefined
    ) {
      return false;
    }

    if (
      this.isActionHasL2PriorityFee() &&
      !this.isL2PriorityFieldsHasBeenFilled()
    ) {
      return false;
    }

    if (
      !areRequiredAcknowledgementsAccepted(
        this.actionDisplay(),
        this.additionalParams(),
      )
    ) {
      return false;
    }

    return true;
  });

  async onAccept() {
    if (!this.isAvailableForApproval()) {
      return;
    }

    this.isLoading.set(true);

    try {
      // Resolve the approval to continue with transaction processing
      // The WalletActionService will handle the state transitions
      this.approvalFlowService.resolveApproval({
        isApproved: true,
        l2PriorityInfo: this.currentL2PriorityFee() as L2PriorityInfo,
        priorityFee: this.currentPriorityFee(),
        additionalParams: this.additionalParams(),
      });
    } catch (error) {
      console.error('Error during approval:', error);
      this.isLoading.set(false);
      this.approvalFlowService.setErrorState('Failed to process approval');
    }
  }

  onReject() {
    this.approvalFlowService.resolveApproval({
      isApproved: false,
    });
  }

  ngOnInit() {
    // Cancels a deferred reject scheduled by a previous instance's destroy —
    // happens when the app-wrapper re-parents the flow outlet between layout
    // branches (wide workspace deactivation) and re-creates this component.
    this.approvalFlowService.notifyApprovalPageAttached();
  }

  ngOnDestroy() {
    // If the component is destroyed while approval is still pending
    // (e.g. user navigated back), reject the pending approval cleanly.
    // Deferred one tick so a re-created instance (layout re-parenting, see
    // ngOnInit) can cancel it instead of silently rejecting the action.
    this.approvalFlowService.notifyApprovalPageDetached();
  }

  setCurrentPriorityFee(priorityFee: bigint | undefined) {
    this.currentPriorityFee.set(priorityFee);
  }

  setAdditionalParam(param: string, value: boolean): void {
    this.additionalParams.update((current) => ({
      ...current,
      [param]: value,
    }));
  }

  setL2CurrentPriorityFee(
    info:
      | {
          priorityFee: bigint;
          baseFee: bigint;
        }
      | undefined,
  ) {
    if (info == undefined) {
      this.currentL2PriorityFee.set(undefined);
      return;
    }

    this.currentL2PriorityFee.set(this.currentL2PriorityFee() || {});
    this.currentL2PriorityFee.set({
      ...this.currentL2PriorityFee(),
      baseFee: info.baseFee,
      priorityFee: info.priorityFee,
    });
  }

  setL2GasLimit(gasLimit: bigint | undefined) {
    if (!gasLimit) {
      this.currentL2PriorityFee.set(undefined);
      return;
    }

    this.currentL2PriorityFee.set(this.currentL2PriorityFee() || {});
    this.currentL2PriorityFee.set({
      ...this.currentL2PriorityFee(),
      gasLimit: gasLimit,
    });
  }
}
