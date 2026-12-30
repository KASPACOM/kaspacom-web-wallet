import {
  computed,
  EnvironmentInjector,
  Injectable,
  Signal,
  signal,
  WritableSignal,
  inject,
} from '@angular/core';
import { PasswordManagerService } from './password-manager.service';
import {
  SavedWalletAccount,
  SavedWalletData,
} from '../types/saved-wallet-data';
import { AppWallet } from '../classes/AppWallet';
import { LOCAL_STORAGE_KEYS } from '../config/consts';
import { AssetType, TransferableAsset } from '../types/transferable-asset';
import { KasplexKrc20Service } from './kasplex-api/kasplex-api.service';
import { firstValueFrom } from 'rxjs';
import { UtilsHelper } from './utils.service';
import { RpcConnectionStatus } from '../types/kaspa-network/rpc-connection-status.enum';
import { EthereumWalletChainManager } from './etherium-services/etherium-wallet-chain.manager';
import { KaspaNetworkConnectionManagerService } from './kaspa-netwrok-services/kaspa-network-connection-manager.service';
import { KaspaWalletMnemonicActionsService } from './kaspa-netwrok-services/kaspa-wallet-mnemonic-actions.service';
import { MonitorService } from './monitor.service';
import { KaspaL1NetworkService } from './kaspa-netwrok-services/kaspa-l1-network.service';
import { assertUsableWalletData } from './wallet-data-state';

export enum VIEW_METHOD {
  L1 = 'l1',
  L2 = 'l2',
}

@Injectable({
  providedIn: 'root',
})
export class WalletService {
  private readonly passwordManagerService = inject(PasswordManagerService);
  private readonly kaspaWalletMnemonicActionsService = inject(
    KaspaWalletMnemonicActionsService,
  );
  private readonly kaspaConnectionManagerService = inject(
    KaspaNetworkConnectionManagerService,
  );
  private readonly kasplexService = inject(KasplexKrc20Service);
  private readonly utilsService = inject(UtilsHelper);
  private readonly injector = inject(EnvironmentInjector);
  private readonly etheriumChainManager = inject(EthereumWalletChainManager);
  private readonly monitorService = inject(MonitorService);
  private readonly kaspaL1NetworkService = inject(KaspaL1NetworkService);

  private currentWalletSignal = signal<AppWallet | undefined>(undefined, {
    equal: () => false,
  });
  private monitoringTransition: Promise<void> = Promise.resolve();
  private walletCleanup: Promise<void> = Promise.resolve();
  // Bounded by currently running action queues, independent of UI/storage refs.
  private readonly actionMonitoringOwners = new Map<string, AppWallet>();

  claimActionMonitoringOwner(wallet: AppWallet): void {
    const id = wallet.getIdWithAccount();
    const previous = this.actionMonitoringOwners.get(id);
    if (previous && previous !== wallet) {
      throw new Error('Another wallet owner is still finishing actions');
    }
    this.actionMonitoringOwners.set(id, wallet);
  }

  getActionMonitoringOwners(): AppWallet[] {
    return [...this.actionMonitoringOwners.values()];
  }

  async releaseActionMonitoringOwner(wallet: AppWallet): Promise<void> {
    const id = wallet.getIdWithAccount();
    if (this.actionMonitoringOwners.get(id) !== wallet) return;
    this.actionMonitoringOwners.delete(id);
    const selected = this.getCurrentWallet();
    if (selected && selected !== wallet && selected.getIdWithAccount() === id) {
      // Old address subscriptions are gone before the replacement can subscribe.
      await this.updateWalletMonitoring([selected], true);
    }
  }

  private queueMonitoring(operation: () => Promise<void>): Promise<void> {
    const result = this.monitoringTransition.then(operation);
    this.monitoringTransition = result.catch(() => undefined);
    return result;
  }

  async updateWalletMonitoring(
    wallets: AppWallet[],
    connected: boolean,
  ): Promise<void> {
    // Invalidate pending starts immediately, even while a selection is in flight.
    if (!connected) {
      const stopped = wallets.map((wallet) =>
        wallet.stopListiningToWalletActions(),
      );
      const settled = Promise.allSettled(stopped);
      await this.queueMonitoring(async () =>
        this.checkCleanupResults(await settled),
      );
      return;
    }
    await this.queueMonitoring(async () => {
      const results = await Promise.allSettled(
        wallets
          .filter((wallet) => {
            const owner = this.actionMonitoringOwners.get(
              wallet.getIdWithAccount(),
            );
            return (
              (!owner || owner === wallet) &&
              (wallet === this.getCurrentWallet() || wallet.isCurrentlyActive())
            );
          })
          .map((wallet) => wallet.startListiningToWalletActions()),
      );
      this.checkCleanupResults(results);
    });
  }

  private checkCleanupResults(results: PromiseSettledResult<unknown>[]): void {
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  private async disposeWallets(wallets: AppWallet[]): Promise<void> {
    const results = await Promise.allSettled(
      wallets.map((wallet) => wallet.dispose()),
    );
    this.checkCleanupResults(results);
  }

  private async cleanupDeletedWallets(
    wallets: AppWallet[],
    shouldEvict: (wallet: AppWallet) => boolean,
  ): Promise<void> {
    const errors: unknown[] = [];
    const selected = this.getCurrentWallet();
    if (selected && shouldEvict(selected)) {
      try {
        await this.deselectCurrentWallet();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.disposeWallets(wallets);
    } catch (error) {
      errors.push(error);
    } finally {
      this.allWalletsSignal.update(
        (current) => current?.filter((wallet) => !shouldEvict(wallet)) ?? [],
      );
    }
    if (errors.length) {
      throw new AggregateError(errors, 'Failed to fully clean up deleted wallet');
    }
  }
  private allWalletsSignal = signal<AppWallet[] | undefined>(undefined);
  private isL2DisplaySignal: WritableSignal<boolean>;
  private isWalletLoaded = false;
  private walletGeneration = 0;

  constructor() {
    let isL2View =
      localStorage.getItem(LOCAL_STORAGE_KEYS.IS_L2_DISPLAY) === 'true';

    const urlParams = new URLSearchParams(window.location.search);
    const viewTypeParam = urlParams.get('view');
    if (viewTypeParam) {
      isL2View = viewTypeParam === VIEW_METHOD.L2;
    }

    if (isL2View && !this.etheriumChainManager.getCurrentChainSignal()()) {
      isL2View = false;
      localStorage.setItem(LOCAL_STORAGE_KEYS.IS_L2_DISPLAY, 'false');
    }

    this.isL2DisplaySignal = signal<boolean>(isL2View);
  }

  async addWallet(
    name: string,
    privateKey?: string,
    mnemonic?: string,
    passphrase?: string,
    accountData?: SavedWalletAccount,
    isNewWallet?: boolean,
  ): Promise<{ sucess: boolean; error?: string }> {
    if (!privateKey && !(mnemonic && accountData)) {
      return {
        sucess: false,
        error: 'Wallet must have a private key or a mnemonic',
      };
    }

    let mnemonicPk = undefined;

    if (!privateKey) {
      mnemonicPk =
        await this.kaspaWalletMnemonicActionsService.getPrivateKeyFromMnemonic(
          mnemonic!,
          accountData!.derivedPath,
          passphrase,
        );

      if (!mnemonicPk) {
        return {
          sucess: false,
          error: 'Invalid mnemonic',
        };
      }
    }

    const isValid = this.kaspaWalletMnemonicActionsService.validatePrivateKey(
      privateKey || mnemonicPk!,
    );

    if (!isValid) {
      return {
        sucess: false,
        error: 'Invalid private key',
      };
    }

    const currentWalletsData = await this.passwordManagerService.getUserData();

    if (
      currentWalletsData.wallets.find(
        (wallet) =>
          (wallet.privateKey && wallet.privateKey === privateKey) ||
          (mnemonic &&
            wallet.mnemonic === mnemonic &&
            wallet.password == passphrase),
      )
    ) {
      return {
        sucess: false,
        error: 'Wallet already exists',
      };
    }

    const id =
      Math.max(...currentWalletsData.wallets.map((wallet) => wallet.id), 0) + 1;

    const walletData = {
      id,
      name,
      privateKey,
      mnemonic,
      password: passphrase,
      version: 1,
      accounts: accountData ? [accountData] : undefined,
    };

    const result = await this.saveWalletData(walletData);

    if (result) {
      this.monitorService.track(
        isNewWallet ? 'Wallet Created' : 'Wallet Imported',
        {
          action_source: 'wallet_onboarding',
        },
      );
      return { sucess: true };
    } else {
      return { sucess: false, error: 'Error adding wallet' };
    }
  }

  async addWalletFromMemonic(
    name: string,
    mnemonic: string,
    derivedPath: string,
    accountName: string,
    passphrase?: string,
    isNewWallet?: boolean,
  ): Promise<{ sucess: boolean; error?: string }> {
    return await this.addWallet(
      name,
      undefined,
      mnemonic,
      passphrase,
      {
        name: accountName,
        derivedPath: derivedPath,
      },
      isNewWallet,
    );
  }

  async addWalletAccount(
    walletId: number,
    derivedPath: string,
    name: string,
  ): Promise<{ success: boolean; error?: string }> {
    const walletsData = await this.passwordManagerService.getUserData();

    const walletAccountData: SavedWalletAccount = {
      name,
      derivedPath,
    };

    const walletData = walletsData.wallets.find((w) => w.id === walletId);

    if (walletData) {
      if (!walletData.version) {
        return {
          success: false,
          error: "Old wallet, can't add accounts",
        };
      }
      walletData.accounts!.push(walletAccountData);
    } else {
      return {
        success: false,
        error: 'Wallet not found',
      };
    }

    const success =
      await this.passwordManagerService.saveWalletsDataWithStoredPassword(
        walletsData,
      );

    if (!success) {
      return {
        success: false,
        error: 'Error adding wallet account',
      };
    }

    const newAccount = this.createAppWalletFromSavedWalletData(
      walletData,
      true,
      walletAccountData,
    );

    this.allWalletsSignal.update((oldValue) => [
      ...(oldValue || []),
      newAccount,
    ]);

    this.monitorService.track('Wallet Account Added', {
      action_source: 'add_wallet_account',
    });

    return {
      success: true,
    };
  }

  async removeWalletAccount(
    walletIdAndAccount: string,
  ): Promise<{ success: boolean; error?: string }> {
    const appWallet = this.getWalletByIdAndAccount(walletIdAndAccount);

    if (!appWallet) {
      return {
        success: false,
        error: 'Wallet not found',
      };
    }

    if (appWallet?.isCurrentlyActive()) {
      return {
        success: false,
        error: 'Wallet is currently active',
      };
    }

    const walletsData = await this.passwordManagerService.getUserData();

    const walletData = walletsData.wallets.find(
      (w) => w.id === appWallet.getId(),
    );

    if (walletData) {
      if (!walletData.version || !walletData.accounts?.length) {
        return {
          success: false,
          error: "Old wallet, can't delete accounts",
        };
      }

      walletData.accounts = walletData.accounts!.filter(
        (wa) => wa.derivedPath !== appWallet.getDerivedPath(),
      );
    } else {
      return {
        success: false,
        error: 'Wallet not found',
      };
    }

    const success =
      await this.passwordManagerService.saveWalletsDataWithStoredPassword(
        walletsData,
      );

    if (!success) {
      return {
        success: false,
        error: 'Error adding wallet account',
      };
    }

    await this.cleanupDeletedWallets(
      [appWallet],
      (wallet) =>
        wallet.getId() === appWallet.getId() &&
        wallet.getDerivedPath() === appWallet.getDerivedPath(),
    );
    return {
      success: true,
    };
  }

  async deleteWallet(walletIdAndAccount: string): Promise<boolean> {
    const appWallet = this.getWalletByIdAndAccount(walletIdAndAccount);

    if (!appWallet) {
      return false;
    }

    if (appWallet?.isCurrentlyActive()) {
      return false;
    }

    const walletsData = await this.passwordManagerService.getUserData();
    const wallets = walletsData.wallets.filter(
      (wallet) => wallet.id !== appWallet.getId(),
    );
    walletsData.wallets = wallets;
    const result =
      await this.passwordManagerService.saveWalletsDataWithStoredPassword(
        walletsData,
      );

    if (!result) {
      return false;
    }
    await this.cleanupDeletedWallets(
      (this.allWalletsSignal() ?? []).filter(
        (wallet) => wallet.getId() === appWallet.getId(),
      ),
      (wallet) => wallet.getId() === appWallet.getId(),
    );

    return result;
  }

  generateMnemonic(wordsCount: number = 12): string {
    return this.kaspaWalletMnemonicActionsService.generateMnemonic(wordsCount);
  }

  getWalletAddressFromMnemonic(
    mnemonic: string,
    password?: string,
  ): string | null {
    return this.kaspaWalletMnemonicActionsService.getWalletAddressFromMnemonic(
      mnemonic,
      password,
    );
  }

  getWalletAddressFromPrivateKey(privateKey: string): string | null {
    try {
      return this.kaspaWalletMnemonicActionsService.convertPrivateKeyToAddress(
        privateKey,
      );
    } catch {
      return null;
    }
  }

  private async saveWalletData(walletData: SavedWalletData): Promise<boolean> {
    const walletsData = await this.passwordManagerService.getUserData();
    walletsData.wallets.push(walletData);

    const result =
      await this.passwordManagerService.saveWalletsDataWithStoredPassword(
        walletsData,
      );

    this.allWalletsSignal.update((oldValue) => [
      ...(oldValue || []),
      this.createAppWalletFromSavedWalletData(
        walletData,
        true,
        walletData.accounts?.[0],
      ),
    ]);

    return result;
  }

  getWalletsCount(): number {
    return this.allWalletsSignal()?.length || 0;
  }

  async loadWallets(loadBalance: boolean = false): Promise<void> {
    // If wallets are already loaded, don't reload them to prevent state corruption
    if (this.isWalletLoaded) {
      console.warn(
        'loadWallets() called but wallets are already loaded. Ignoring to prevent state corruption.',
      );
      return;
    }

    await this.forceReloadWallets(loadBalance);
  }

  /**
   * Force reload wallets from storage - use sparingly and only when necessary
   * This should only be used during onboarding when new wallets are created
   */
  async forceReloadWallets(loadBalance: boolean = false): Promise<void> {
    const generation = ++this.walletGeneration;
    const walletsData = await this.passwordManagerService.getUserData();
    if (generation !== this.walletGeneration) return;
    assertUsableWalletData(walletsData);
    await this.clearWallets();
    if (generation !== this.walletGeneration) return;

    const allWallets: AppWallet[] = [];

    try {
      for (const wallet of walletsData.wallets) {
        if (wallet.accounts && wallet.accounts.length) {
          for (const walletAccount of wallet.accounts) {
            allWallets.push(
              this.createAppWalletFromSavedWalletData(
                wallet,
                loadBalance,
                walletAccount,
              ),
            );
          }
        } else {
          allWallets.push(
            this.createAppWalletFromSavedWalletData(
              wallet,
              loadBalance,
              undefined,
            ),
          );
        }
      }
    } catch (error) {
      try {
        await this.disposeWallets(allWallets);
      } catch (cleanupError) {
        console.warn(
          'Failed to clean up partially loaded wallets',
          cleanupError,
        );
      }
      throw error;
    }
    this.allWalletsSignal.set(allWallets);
    this.isWalletLoaded = true;
  }

  /**
   * Reset the wallet loading state - only for testing or emergency situations
   */
  async resetWalletLoadingState(): Promise<void> {
    this.walletGeneration++;
    await this.clearWallets();
  }

  private async clearWallets(): Promise<void> {
    const wallets = new Set(this.allWalletsSignal() ?? []);
    if (this.currentWalletSignal()) wallets.add(this.currentWalletSignal()!);
    this.isWalletLoaded = false;
    // Keep every in-flight cleanup in the chain, including after clearing the
    // published refs, so a newer reload cannot publish over a live old owner.
    const disposal = this.walletCleanup.then(() =>
      this.disposeWallets([...wallets]),
    );
    // Report this failure to its caller without poisoning subsequent cleanup.
    this.walletCleanup = disposal.catch(() => undefined);
    this.allWalletsSignal.set(undefined);
    this.currentWalletSignal.set(undefined);
    await disposal;
    await this.monitoringTransition;
  }

  getAllWallets(loadBalance: boolean = false): Signal<AppWallet[] | undefined> {
    if (loadBalance) {
      this.allWalletsSignal()?.forEach((wallet) => {
        wallet.refreshUtxosBalance();
      });
    }

    return this.allWalletsSignal.asReadonly();
  }

  getAllWalletsByIdAndAccount(): { [id: string]: AppWallet } | undefined {
    const wallets = this.getAllWallets()();
    return wallets?.reduce(
      (obj, wallet) => {
        obj[wallet.getIdWithAccount()] = wallet;
        return obj;
      },
      {} as { [key: string]: AppWallet },
    );
  }

  getAllWalletsById(): { [id: number]: AppWallet } | undefined {
    const wallets = this.getAllWallets()();
    return wallets?.reduce(
      (obj, wallet) => {
        obj[wallet.getId()] = wallet;
        return obj;
      },
      {} as { [key: number]: AppWallet },
    );
  }

  getWalletById(
    id: number,
    loadBalance: boolean = false,
  ): AppWallet | undefined {
    const wallet = this.getAllWalletsByIdAndAccount()?.[id];

    if (wallet && loadBalance) {
      wallet.refreshUtxosBalance();
    }

    return wallet;
  }

  getWalletByIdAndAccount(
    idWithAccount: string,
    loadBalance: boolean = false,
  ): AppWallet | undefined {
    const wallet = this.getAllWalletsByIdAndAccount()?.[idWithAccount];

    if (wallet && loadBalance) {
      wallet.refreshUtxosBalance();
    }

    return wallet;
  }

  async selectCurrentWalletFromLocalStorageNullsafe(): Promise<boolean> {
    let walletIdWithAccount = localStorage.getItem(
      LOCAL_STORAGE_KEYS.CURRENT_SELECTED_WALLET,
    );
    if (!walletIdWithAccount) {
      const allWallets = this.getAllWallets();
      if (!allWallets) {
        return false;
      }
      const len = allWallets()?.length || 0;
      if (len > 0) {
        walletIdWithAccount = allWallets()![0].getIdWithAccount();
      }
    }
    if (!walletIdWithAccount) {
      localStorage.removeItem(LOCAL_STORAGE_KEYS.CURRENT_SELECTED_WALLET);
      this.currentWalletSignal.set(undefined);
      return false;
    }

    return this.selectCurrentWallet(walletIdWithAccount) !== undefined;
  }

  async selectCurrentWalletFromLocalStorage(): Promise<void> {
    const walletIdWithAccount = localStorage.getItem(
      LOCAL_STORAGE_KEYS.CURRENT_SELECTED_WALLET,
    );
    await this.selectCurrentWallet(walletIdWithAccount!);
  }

  selectCurrentWallet(walletIdWithAccount: string): AppWallet | undefined {
    if (walletIdWithAccount == this.currentWalletSignal()?.getIdWithAccount()) {
      return this.currentWalletSignal();
    }

    if (this.currentWalletSignal()) {
      void this.deselectCurrentWallet().catch((error) => {
        console.warn('Failed to stop deselected wallet monitoring', error);
      });
    }

    this.currentWalletSignal.set(
      this.getWalletByIdAndAccount(walletIdWithAccount, true),
    );

    if (!this.currentWalletSignal()) {
      return undefined;
    }

    localStorage.setItem(
      LOCAL_STORAGE_KEYS.CURRENT_SELECTED_WALLET,
      walletIdWithAccount,
    );

    if (
      this.kaspaConnectionManagerService.getConnectionStatusSignal()() ==
      RpcConnectionStatus.CONNECTED
    ) {
      const selectedWallet = this.getCurrentWallet()!;
      void this.updateWalletMonitoring([selectedWallet], true).catch(
        (error) => {
          console.warn('Failed to start selected wallet monitoring', error);
        },
      );
    }

    return this.currentWalletSignal();
  }

  getCurrentWallet(): AppWallet | undefined {
    return this.currentWalletSignal();
  }

  getCurrentWalletSignal(): Signal<AppWallet | undefined> {
    return this.currentWalletSignal.asReadonly();
  }

  async deselectCurrentWallet(): Promise<void> {
    const wallet = this.currentWalletSignal();
    if (!wallet) return;
    localStorage.removeItem(LOCAL_STORAGE_KEYS.CURRENT_SELECTED_WALLET);
    this.currentWalletSignal.set(undefined);
    if (!wallet.isCurrentlyActive()) {
      // Request stop before awaiting so a pending start is immediately invalidated.
      const stopped = wallet.stopListiningToWalletActions();
      const settled = Promise.allSettled([stopped]);
      await this.queueMonitoring(async () =>
        this.checkCleanupResults(await settled),
      );
    }
  }

  async logout(): Promise<void> {
    this.passwordManagerService.clearPassword();
    localStorage.removeItem(LOCAL_STORAGE_KEYS.CURRENT_SELECTED_WALLET);
    await this.resetWalletLoadingState();
  }

  async getAllAvailableAssetsForCurrentWallet(): Promise<TransferableAsset[]> {
    if (!this.getCurrentWallet()) {
      return [];
    }

    let additionalAssets: TransferableAsset[] = [];

    try {
      const krc20Assets = await this.getKrc20AvailableAssetsForCurrentWallet();
      additionalAssets = [...additionalAssets, ...krc20Assets];
    } catch (error) {
      console.error(error);
    }

    return [
      {
        ticker: 'TKAS',
        type: AssetType.KAS,
        availableAmount:
          this.getCurrentWallet()?.getCurrentWalletStateBalanceSignalValue()
            ?.mature || 0n,
        name: 'TKAS',
      },
      ...additionalAssets,
    ];
  }

  async getKrc20AvailableAssetsForCurrentWallet(): Promise<
    TransferableAsset[]
  > {
    const krc20tokens = await firstValueFrom(
      this.kasplexService.getWalletTokenList(
        this.getCurrentWallet()!.getAddress(),
      ),
    );

    return krc20tokens.result.map((token) => ({
      ticker: token.tick,
      type: AssetType.KRC20,
      availableAmount: BigInt(token.balance),
      name: token.tick,
    }));
  }

  async updateWalletName(wallet: AppWallet, newName: string): Promise<boolean> {
    if (this.utilsService.isNullOrEmptyString(newName)) {
      return false;
    }
    const walletsData = await this.passwordManagerService.getUserData();

    const walletData = walletsData.wallets.find((w) => w.id === wallet.getId());

    if (walletData) {
      walletData.name = newName;

      // Update current wallet signal if this is the current wallet
      const currentWallet = this.currentWalletSignal();
      if (currentWallet && walletData.id === currentWallet.getId()) {
        currentWallet?.setName(walletData.name);
        this.currentWalletSignal.set(currentWallet);
      }

      // Update all wallet instances in allWalletsSignal
      this.allWalletsSignal.update((wallets) => {
        if (!wallets) return wallets;
        return wallets.map((w) => {
          if (w.getId() === walletData.id) {
            w.setName(walletData.name);
            return w;
          }
          return w;
        });
      });
    } else {
      return false;
    }

    return await this.passwordManagerService.saveWalletsDataWithStoredPassword(
      walletsData,
    );
  }

  async updateWalletAccountName(
    wallet: AppWallet,
    newName: string,
  ): Promise<boolean> {
    if (this.utilsService.isNullOrEmptyString(newName)) {
      return false;
    }

    const walletsData = await this.passwordManagerService.getUserData();
    const walletData = walletsData.wallets.find((w) => w.id === wallet.getId());

    if (!walletData?.accounts?.length) {
      return false;
    }

    const accountData = walletData.accounts.find(
      (account) => account.derivedPath === wallet.getDerivedPath(),
    );

    if (!accountData) {
      return false;
    }

    accountData.name = newName;

    const currentWallet = this.currentWalletSignal();
    if (
      currentWallet &&
      currentWallet.getIdWithAccount() === wallet.getIdWithAccount()
    ) {
      currentWallet.setAccountName(newName);
      this.currentWalletSignal.set(currentWallet);
    }

    this.allWalletsSignal.update((wallets) => {
      if (!wallets) {
        return wallets;
      }

      return wallets.map((existingWallet) => {
        if (
          existingWallet.getId() === wallet.getId() &&
          existingWallet.getDerivedPath() === wallet.getDerivedPath()
        ) {
          existingWallet.setAccountName(newName);
          return existingWallet;
        }

        return existingWallet;
      });
    });

    return await this.passwordManagerService.saveWalletsDataWithStoredPassword(
      walletsData,
    );
  }

  getWalletAccountNumberFromDerivedPath(derivedPath: string): number {
    const lastAccount = derivedPath.split('/').pop();
    const accountNumber = Number(lastAccount);

    if (isNaN(accountNumber)) {
      throw new Error('Invalid derived path');
    }

    return accountNumber;
  }

  replaceWalletAccountNumberFromDerivedPath(
    derivedPath: string,
    newAccountNumber: number,
  ): string {
    const pathComponents = derivedPath.split('/');
    pathComponents.pop();
    pathComponents.push(newAccountNumber.toString());

    return pathComponents.join('/');
  }

  private createAppWalletFromSavedWalletData(
    savedWalletData: SavedWalletData,
    shoudLoadBalance: boolean,
    account: SavedWalletAccount | undefined,
  ): AppWallet {
    return new AppWallet(
      savedWalletData,
      shoudLoadBalance,
      account,
      this.injector,
    );
  }

  setL2Display(value: boolean) {
    localStorage.setItem(LOCAL_STORAGE_KEYS.IS_L2_DISPLAY, value.toString());
    this.isL2DisplaySignal.set(value);
  }

  isL2Display(): boolean {
    return this.isL2DisplaySignal();
  }

  getIsL2DisplaySignal(): Signal<boolean> {
    return this.isL2DisplaySignal.asReadonly();
  }

  getCurrentDisplayNativeTokenName(): string {
    if (this.isL2DisplaySignal()) {
      return (
        this.etheriumChainManager.getCurrentWalletProvider()?.getConfig()
          .nativeCurrency.symbol || 'KAS'
      );
    } else {
      return 'KAS';
    }
  }

  public getCurrentDisplayWalletAddress = computed(() => {
    this.kaspaL1NetworkService.getCurrentNetworkSignal()();
    return this.isL2DisplaySignal()
      ? this.currentWalletSignal()?.getL2WalletAddress()
      : this.currentWalletSignal()?.getAddress();
  });

  public getCurrentDisplayWalletAddressAsString = computed(() => {
    return this.getCurrentDisplayWalletAddress() || '';
  });
}
