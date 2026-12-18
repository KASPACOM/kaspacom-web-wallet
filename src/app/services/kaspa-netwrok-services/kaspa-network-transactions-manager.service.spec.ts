import { KaspaNetworkTransactionsManagerService } from './kaspa-network-transactions-manager.service';
import { UtilsHelper } from '../utils.service';
import { WalletDisposedError } from '../../classes/AppWallet';

describe('wallet-owned RPC connection wait cancellation', () => {
  it('cancels the disposed waiter without canceling the shared connection or retrying its callback', async () => {
    let connected!: () => void;
    const sharedConnection = new Promise<void>(
      (resolve) => (connected = resolve),
    );
    const waitForConnection = jasmine
      .createSpy()
      .and.returnValue(sharedConnection);
    // Exercise the real retry and connectAndDo code without constructing SDK/DI owners.
    const manager: KaspaNetworkTransactionsManagerService = Object.assign(
      Object.create(KaspaNetworkTransactionsManagerService.prototype),
      {
        connectionManager: { waitForConnection },
        utils: { retryOnError: UtilsHelper.prototype.retryOnError },
      },
    );
    const lifetime = new AbortController();
    const remove = spyOn(
      lifetime.signal,
      'removeEventListener',
    ).and.callThrough();
    const canceledAction = jasmine
      .createSpy()
      .and.resolveTo('must not execute');
    const otherAction = jasmine
      .createSpy()
      .and.resolveTo('other wallet result');
    const canceled = manager.connectAndDo(
      canceledAction,
      Infinity,
      lifetime.signal,
    );
    const other = manager.connectAndDo(otherAction);
    lifetime.abort();
    await expectAsync(canceled).toBeRejectedWithError(WalletDisposedError);
    expect(canceledAction).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
    connected();
    await expectAsync(other).toBeResolvedTo('other wallet result');
    expect(waitForConnection).toHaveBeenCalledTimes(2);
    expect(canceledAction).not.toHaveBeenCalled();
    expect(otherAction).toHaveBeenCalledTimes(1);
  });
});
