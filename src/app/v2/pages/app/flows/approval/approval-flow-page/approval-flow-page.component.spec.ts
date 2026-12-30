import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ApprovalFlowPageComponent } from './approval-flow-page.component';
import { ApprovalFlowService } from '../../../../../services/approval-flow.service';
import { WalletService } from '../../../../../../services/wallet.service';
import { ReviewActionDataService } from '../../../../../../services/action-info-services/review-action-data.service';
import { SwapContextService } from '../../../../../services/swap-context.service';

describe('Approval form ownership', () => {
  it('resets consent and form state for a replacement, preserving progress updates', () => {
    const config = signal({ instanceId: 1, state: 'approval' });
    TestBed.configureTestingModule({
      providers: [
        { provide: ApprovalFlowService, useValue: { currentApprovalConfig: config } },
        { provide: WalletService, useValue: {} },
        { provide: ReviewActionDataService, useValue: {} },
        { provide: SwapContextService, useValue: {} },
      ],
    });
    const component: any = TestBed.runInInjectionContext(
      () => new ApprovalFlowPageComponent(),
    );
    component.additionalParams.set({ acknowledgeDotkDataLoss: true });
    component.currentPriorityFee.set(1n);
    component.currentL2PriorityFee.set({ baseFee: 2n });
    component.isLoading.set(true);

    config.set({ instanceId: 1, state: 'processing' });
    expect(component.additionalParams().acknowledgeDotkDataLoss).toBeTrue();
    expect(component.isLoading()).toBeTrue();

    config.set({ instanceId: 2, state: 'approval' });
    expect(component.additionalParams()).toEqual({});
    expect(component.currentPriorityFee()).toBeUndefined();
    expect(component.currentL2PriorityFee()).toBeUndefined();
    expect(component.isLoading()).toBeFalse();
  });
});
