import { TestBed } from '@angular/core/testing';
import init from '../../../../public/kaspa/kaspa';
import { RpcService } from './rpc.service';
import { KaspaL1NetworkService } from './kaspa-l1-network.service';
import { KaspaNetworkConnectionManagerService } from './kaspa-network-connection-manager.service';

describe('RPC disconnect callback ownership', () => {
  let service: RpcService;
  beforeAll(async () => {
    await init({ module_or_path: '/kaspa/kaspa_bg.wasm' });
  });
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: KaspaL1NetworkService,
          useValue: {
            getNetworkId: () => 'testnet-10',
            getCurrentNetwork: () => ({ kaspaWrpcUrls: ['ws://127.0.0.1:1'] }),
          },
        },
      ],
    });
    service = TestBed.inject(RpcService);
  });

  it('removes only its own event/callback on replacement, leaving SDK owners intact', () => {
    for (let index = 0; index < 3; index++) {
      const previous = service.getRpc()!;
      const ownCallback = () => undefined;
      const remove = spyOn(previous, 'removeEventListener').and.callThrough();
      const removeAll = spyOn(
        previous,
        'removeAllEventListeners',
      ).and.callThrough();
      spyOn(previous, 'disconnect').and.resolveTo();
      service.setDisconnectHandler(previous, ownCallback);
      service.refreshRpc();
      expect(remove).toHaveBeenCalledOnceWith('disconnect', ownCallback);
      expect(removeAll).not.toHaveBeenCalled();
    }
  });

  it('removes the current callback once on connection-manager destruction', () => {
    const manager = TestBed.inject(KaspaNetworkConnectionManagerService);
    const rpc = service.getRpc()!;
    const callback = () => undefined;
    const remove = spyOn(rpc, 'removeEventListener').and.callThrough();
    service.setDisconnectHandler(rpc, callback);
    manager.ngOnDestroy();
    manager.ngOnDestroy();
    expect(remove).toHaveBeenCalledOnceWith('disconnect', callback);
  });
});
