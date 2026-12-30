import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AppWallet } from '../classes/AppWallet';
import { WalletService } from './wallet.service';
import { PasswordManagerService } from './password-manager.service';
import { KaspaWalletMnemonicActionsService } from './kaspa-netwrok-services/kaspa-wallet-mnemonic-actions.service';
import { KaspaNetworkConnectionManagerService } from './kaspa-netwrok-services/kaspa-network-connection-manager.service';
import { KaspaL1NetworkService } from './kaspa-netwrok-services/kaspa-l1-network.service';
import { KasplexKrc20Service } from './kasplex-api/kasplex-api.service';
import { UtilsHelper } from './utils.service';
import { EthereumWalletChainManager } from './etherium-services/etherium-wallet-chain.manager';
import { MonitorService } from './monitor.service';
import { RpcConnectionStatus } from '../types/kaspa-network/rpc-connection-status.enum';

describe('WalletService monitoring ownership', () => {
  let service: WalletService;
  const saved = { id: 'data', version: '1', wallets: [] as any[] };
  const passwordManager = {
    getUserData: async () => saved,
    saveWalletsDataWithStoredPassword: async () => true,
    clearPassword: () => undefined,
  };
  function walletFixture(id: number) {
    return {
      getId: () => id,
      getIdWithAccount: () => `${id}-no-account`,
      isCurrentlyActive: () => false,
      refreshUtxosBalance: jasmine.createSpy().and.resolveTo(),
      startListiningToWalletActions: jasmine.createSpy('start').and.resolveTo(),
      stopListiningToWalletActions: jasmine.createSpy('stop').and.resolveTo(),
      dispose: jasmine.createSpy('dispose').and.resolveTo(),
      setName: jasmine.createSpy(),
    };
  }
  function setWallets(wallets: ReturnType<typeof walletFixture>[]) {
    (service as any).allWalletsSignal.set(wallets);
  }
  beforeEach(() => {
    saved.wallets = [];
    localStorage.removeItem('isL2Display');
    TestBed.configureTestingModule({
      providers: [
        { provide: PasswordManagerService, useValue: passwordManager },
        { provide: KaspaWalletMnemonicActionsService, useValue: {} },
        {
          provide: KaspaNetworkConnectionManagerService,
          useValue: {
            getConnectionStatusSignal: () =>
              signal(RpcConnectionStatus.CONNECTED),
          },
        },
        { provide: KasplexKrc20Service, useValue: {} },
        {
          provide: UtilsHelper,
          useValue: { isNullOrEmptyString: () => false },
        },
        {
          provide: EthereumWalletChainManager,
          useValue: { getCurrentChainSignal: () => signal(undefined) },
        },
        { provide: MonitorService, useValue: {} },
        { provide: KaspaL1NetworkService, useValue: {} },
      ],
    });
    service = TestBed.inject(WalletService);
  });

  it('waits for the old selected wallet to stop before starting the next one', async () => {
    const old = walletFixture(1);
    const next = walletFixture(2);
    setWallets([old, next]);
    service.selectCurrentWallet(old.getIdWithAccount());
    await service.updateWalletMonitoring([old as unknown as AppWallet], true);
    let finishStop!: () => void;
    old.stopListiningToWalletActions.and.returnValue(
      new Promise<void>((resolve) => (finishStop = resolve)),
    );
    service.selectCurrentWallet(next.getIdWithAccount());
    await Promise.resolve();
    expect(next.startListiningToWalletActions).not.toHaveBeenCalled();
    finishStop();
    await service.updateWalletMonitoring([next as unknown as AppWallet], true);
    expect(next.startListiningToWalletActions).toHaveBeenCalled();
    expect(service.getCurrentWallet()).toBe(next as unknown as AppWallet);
  });

  it('does not start an obsolete queued selection', async () => {
    const first = walletFixture(1);
    const second = walletFixture(2);
    setWallets([first, second]);
    service.selectCurrentWallet(first.getIdWithAccount());
    service.selectCurrentWallet(second.getIdWithAccount());
    await service.updateWalletMonitoring(
      [second as unknown as AppWallet],
      true,
    );
    expect(first.startListiningToWalletActions).not.toHaveBeenCalled();
    expect(first.stopListiningToWalletActions).toHaveBeenCalledTimes(1);
    expect(second.startListiningToWalletActions).toHaveBeenCalled();
  });

  it('permanently disposes all owners on reload and logout', async () => {
    const first = walletFixture(1);
    const second = walletFixture(2);
    setWallets([first, second]);
    await service.forceReloadWallets();
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).toHaveBeenCalledTimes(1);
    const third = walletFixture(3);
    setWallets([third]);
    await service.logout();
    expect(third.dispose).toHaveBeenCalledTimes(1);
    expect(service.getAllWallets()()).toBeUndefined();
  });

  it('preserves the live owner identity when renaming a wallet', async () => {
    const wallet = walletFixture(1);
    setWallets([wallet]);
    saved.wallets = [{ id: 1, name: 'before', privateKey: 'fixture' }];
    service.selectCurrentWallet(wallet.getIdWithAccount());
    await service.updateWalletName(wallet as unknown as AppWallet, 'after');
    expect(service.getCurrentWallet()).toBe(wallet as unknown as AppWallet);
    expect(service.getAllWallets()()![0]).toBe(wallet as unknown as AppWallet);
    await service.updateWalletMonitoring(
      [wallet as unknown as AppWallet],
      false,
    );
  });
  it('does not republish a delayed reload after logout', async () => {
    let load!: (value: typeof saved) => void;
    spyOn(passwordManager, 'getUserData').and.returnValue(
      new Promise((resolve) => (load = resolve)),
    );
    const create = spyOn<any>(service, 'createAppWalletFromSavedWalletData');
    const reloaded = service.forceReloadWallets();
    await service.logout();
    load({
      ...saved,
      wallets: [{ id: 1, name: 'stale', privateKey: 'fixture' }],
    });
    await reloaded;
    expect(create).not.toHaveBeenCalled();
    expect(service.getAllWallets()()).toBeUndefined();
  });

  it('does not overwrite a newer reload after delayed old-owner cleanup', async () => {
    const old = walletFixture(1);
    const replacement = walletFixture(2);
    setWallets([old]);
    let finishCleanup!: () => void;
    old.dispose.and.returnValue(
      new Promise<void>((resolve) => (finishCleanup = resolve)),
    );
    saved.wallets = [{ id: 2, name: 'new', privateKey: 'fixture' }];
    const create = spyOn<any>(
      service,
      'createAppWalletFromSavedWalletData',
    ).and.returnValue(replacement);
    const first = service.forceReloadWallets();
    await Promise.resolve();
    const second = service.forceReloadWallets();
    let secondFinished = false;
    void second.then(() => (secondFinished = true));
    await Promise.resolve();
    expect(secondFinished).toBeFalse();
    expect(create).not.toHaveBeenCalled();
    finishCleanup();
    await Promise.all([first, second]);
    expect(secondFinished).toBeTrue();
    expect(create).toHaveBeenCalledTimes(1);
    expect(service.getAllWallets()()![0]).toBe(
      replacement as unknown as AppWallet,
    );
    expect(replacement.dispose).not.toHaveBeenCalled();
  });

  it('evicts a deleted wallet and attempts disposal even when deselection fails', async () => {
    const wallet = walletFixture(7);
    setWallets([wallet]);
    (service as any).currentWalletSignal.set(wallet);
    saved.wallets = [{ id: 7, name: 'deleted', privateKey: 'fixture' }];
    const deselectError = new Error('deselect failed');
    const disposeError = new Error('dispose failed');
    wallet.stopListiningToWalletActions.and.rejectWith(deselectError);
    wallet.dispose.and.rejectWith(disposeError);

    await expectAsync(
      service.deleteWallet(wallet.getIdWithAccount()),
    ).toBeRejectedWithError(AggregateError);

    expect(wallet.stopListiningToWalletActions).toHaveBeenCalled();
    expect(wallet.dispose).toHaveBeenCalled();
    expect(service.getAllWallets()()).toEqual([]);
    expect(service.getCurrentWallet()).toBeUndefined();
  });
});
