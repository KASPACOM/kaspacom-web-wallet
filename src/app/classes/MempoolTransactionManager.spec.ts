import { MempoolTransactionManager } from './MempoolTransactionManager';

describe('MempoolTransactionManager', () => {
  it('contains malformed responses from background refreshes', async () => {
    const malformedResponse = new Error(
      'Error processing JSON: missing field id at line 1 column 30479',
    );
    const rpc = {
      getMempoolEntriesByAddresses: jasmine
        .createSpy('getMempoolEntriesByAddresses')
        .and.rejectWith(malformedResponse),
    };
    const onRpcError = jasmine
      .createSpy('onRpcError')
      .and.callFake((error: unknown) => error as Error);
    const manager = new MempoolTransactionManager(
      rpc as never,
      'kaspatest:fixture',
      onRpcError,
    );

    manager.refreshMempoolTransactionsInBackground();
    await new Promise((resolve) => setTimeout(resolve));

    expect(onRpcError).toHaveBeenCalledWith(
      malformedResponse,
      'getMempoolEntriesByAddresses',
      true,
    );
    expect(onRpcError).toHaveBeenCalledTimes(1);
  });

  it('logs unexpected errors from background refreshes instead of swallowing them', async () => {
    const unexpectedError = new Error('network timeout');
    const rpc = {
      getMempoolEntriesByAddresses: jasmine
        .createSpy('getMempoolEntriesByAddresses')
        .and.rejectWith(unexpectedError),
    };
    const onRpcError = jasmine
      .createSpy('onRpcError')
      .and.callFake((error: unknown) => error as Error);
    const manager = new MempoolTransactionManager(
      rpc as never,
      'kaspatest:fixture',
      onRpcError,
    );
    spyOn(console, 'warn');

    manager.refreshMempoolTransactionsInBackground();
    await new Promise((resolve) => setTimeout(resolve));

    expect(console.warn).toHaveBeenCalledWith(
      'Background mempool refresh failed',
      unexpectedError,
    );
  });

  it('does not double-log a malformed response that was already reported by onRpcError', async () => {
    const malformedResponse = new Error(
      'Error processing JSON: missing field id at line 1 column 30479',
    );
    const rpc = {
      getMempoolEntriesByAddresses: jasmine
        .createSpy('getMempoolEntriesByAddresses')
        .and.rejectWith(malformedResponse),
    };
    const onRpcError = jasmine
      .createSpy('onRpcError')
      .and.callFake((error: unknown) => error as Error);
    const manager = new MempoolTransactionManager(
      rpc as never,
      'kaspatest:fixture',
      onRpcError,
    );
    spyOn(console, 'warn');

    manager.refreshMempoolTransactionsInBackground();
    await new Promise((resolve) => setTimeout(resolve));

    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('MempoolTransactionManager lifecycle', () => {
  function fixture() {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const rpc = {
      subscribeUtxosChanged: jasmine.createSpy().and.resolveTo(),
      unsubscribeUtxosChanged: jasmine.createSpy().and.resolveTo(),
      addEventListener: jasmine
        .createSpy()
        .and.callFake((event: string, callback: (event: unknown) => void) => {
          const callbacks = listeners.get(event) ?? new Set();
          callbacks.add(callback);
          listeners.set(event, callbacks);
        }),
      removeEventListener: jasmine
        .createSpy()
        .and.callFake((event: string, callback: (event: unknown) => void) => {
          listeners.get(event)?.delete(callback);
        }),
      getMempoolEntriesByAddresses: jasmine
        .createSpy()
        .and.resolveTo({ entries: [{ sending: [], receiving: [] }] }),
    };
    return {
      rpc,
      listeners,
      manager: new MempoolTransactionManager(rpc as never, 'kaspatest:fixture'),
    };
  }

  it('only refreshes for UTXO events and balances repeated manager lifecycles', async () => {
    for (let index = 0; index < 3; index++) {
      const { rpc, listeners, manager } = fixture();
      await Promise.all([manager.init(), manager.init()]);
      expect(listeners.get('utxos-changed')?.size).toBe(1);
      listeners.get('block-added')?.forEach((callback) => callback({}));
      await Promise.resolve();
      expect(rpc.getMempoolEntriesByAddresses).toHaveBeenCalledTimes(1);
      listeners.get('utxos-changed')?.forEach((callback) => callback({}));
      await new Promise((resolve) => setTimeout(resolve));
      expect(rpc.getMempoolEntriesByAddresses).toHaveBeenCalledTimes(2);
      await Promise.all([manager.dispose(), manager.dispose()]);
      expect(listeners.get('utxos-changed')?.size).toBe(0);
      expect(rpc.subscribeUtxosChanged).toHaveBeenCalledTimes(1);
      expect(rpc.unsubscribeUtxosChanged).toHaveBeenCalledTimes(1);
    }
  });

  it('cleans the listener and subscription if initial refresh fails', async () => {
    const { rpc, listeners, manager } = fixture();
    const failure = new Error('initial refresh failed');
    rpc.getMempoolEntriesByAddresses.and.rejectWith(failure);
    await expectAsync(manager.init()).toBeRejectedWith(failure);
    await manager.dispose();
    expect(listeners.get('utxos-changed')?.size).toBe(0);
    expect(rpc.unsubscribeUtxosChanged).toHaveBeenCalledTimes(1);
  });

  it('waits for delayed subscription before completing disposal', async () => {
    const { rpc, listeners, manager } = fixture();
    let subscribed!: () => void;
    rpc.subscribeUtxosChanged.and.returnValue(
      new Promise<void>((resolve) => (subscribed = resolve)),
    );
    const initialized = manager.init();
    const disposed = manager.dispose();
    subscribed();
    await Promise.all([initialized, disposed]);
    expect(listeners.get('utxos-changed')?.size ?? 0).toBe(0);
    expect(rpc.unsubscribeUtxosChanged).toHaveBeenCalledTimes(1);
  });
});
