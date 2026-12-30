// Offline regressions execute the repository's actual TypeScript methods.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = process.env.WALLET_SOURCE_ROOT || path.resolve(__dirname, '../..');
const read = p => process.env.WALLET_SOURCE_REV
  ? require('node:child_process').execFileSync('git', ['show', `${process.env.WALLET_SOURCE_REV}:src/app/${p}`], {cwd:root,encoding:'utf8'})
  : fs.readFileSync(path.join(root, 'src/app', p), 'utf8');
const signal = value => Object.assign(() => value, { set: v => { value = v; } });
function methods(file, names, context = {}) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const cls = source.statements.find(n => ts.isClassDeclaration(n) && n.members.some(m => names.includes(m.name?.getText(source))));
  const members = cls.members.filter(m => names.includes(m.name?.getText(source)));
  assert.equal(members.length, names.length, `Missing test target in ${file}`);
  const code = `class Subject {${members.map(m => m.getText(source)).join('\n')}}; return Subject;`;
  const js = ts.transpileModule(code, {compilerOptions: {target:ts.ScriptTarget.ES2022}}).outputText;
  return new (new Function(...Object.keys(context), js)(...Object.values(context)))();
}
const providerFile = 'services/etherium-services/base-ethereum-provider.ts';
function providerHarness() {
  const code = ts.transpileModule(read(providerFile), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const output = {};
  new Function('exports','require',code)(output, n => n === 'ethers' ? {ethers:{}} : {environment:{isProduction:true}});
  const providers = [];
  let calls = 0;
  class Provider extends output.BaseEthereumProvider {
    createProvider(url) {
      let complete;
      const receipt = new Promise(resolve => { complete = resolve; });
      const p = {url, destroyed:false, getBalance:async()=>{if(calls++===0)throw Error('retry');return 12n;}, waitForTransaction:()=>receipt, complete, destroy(){this.destroyed=true;}};
      providers.push(p); return p;
    }
  }
  return {provider:new Provider({rpcUrls:['one','two'],chainId:'0x1',chainName:'Test'}), providers};
}
test('balance retry leaves borrowed provider and pending receipt alive, releases fallback', async()=>{
  const {provider,providers}=providerHarness();
  const borrowed=provider.getProvider();
  const receipt=provider.getTransactionReceipt('receipt');
  assert.equal(await provider.getWalletBalance('address'),12n);
  assert.equal(borrowed.destroyed,false);
  assert.equal(provider.getProvider(),borrowed);
  assert.equal(providers[1].url,'two');
  assert.equal(providers[1].destroyed,true);
  borrowed.complete('confirmed');
  assert.equal(await receipt,'confirmed');
  provider.disconnect(); assert.equal(borrowed.destroyed,true);
});
test('disconnect during retry backoff cannot create another provider', async()=>{
  const {provider,providers}=providerHarness();
  const pending=provider.getWalletBalance('address');
  provider.disconnect();
  await assert.rejects(pending,/disconnected/);
  assert.equal(providers.length,1);
});
test('cleanup rejection reaches caller but does not poison next reset', async()=>{
  const service=methods('services/wallet.service.ts',['clearWallets','resetWalletLoadingState']);
  let calls=0;
  Object.assign(service,{allWalletsSignal:signal([]),currentWalletSignal:signal(undefined),walletGeneration:0,walletCleanup:Promise.resolve(),monitoringTransition:Promise.resolve(),disposeWallets:async()=>{if(++calls===1)throw Error('dispose failed');}});
  await assert.rejects(service.resetWalletLoadingState(),/dispose failed/);
  await service.resetWalletLoadingState();
  assert.equal(calls,2); assert.equal(service.walletGeneration,2);
});
test('L2 balance renders with no L1 state, missing L2 remains zero',()=>{
  const wallet={getCurrentWalletStateBalanceSignalValue:()=>undefined,getL2WalletStateSignal:()=>()=>({balanceFormatted:7})};
  // Field initialization needs injected collaborators before computed evaluation.
  const subject=methods('v2/pages/app/home/balance/balance.component.ts',['kasBalance'],{computed:fn=>fn});
  Object.assign(subject,{kasBalanceInput:()=>null,walletService:{getCurrentWallet:()=>wallet,isL2Display:()=>true}});
  assert.equal(subject.kasBalance(),7);
  wallet.getL2WalletStateSignal=()=>()=>undefined;
  assert.equal(subject.kasBalance(),0);
});
test('failed unlock locks password before cleanup, even if cleanup rejects',async()=>{
  class WalletDataStateError extends Error {}
  const subject=methods('v2/pages/onboarding-page-v2/onboarding-page-v2.component.ts',['onSubmit'],{WalletDataStateError,console:{error(){}}});
  const events=[];
  Object.assign(subject,{loginForm:{invalid:false,controls:{password:{value:'offline-test'}},get:()=>({setErrors:e=>events.push(e)})},isSubmitting:signal(false),passwordManagerService:{checkAndLoadPassword:async()=>true,clearPassword:()=>events.push('locked')},walletService:{loadWallets:async()=>{throw new WalletDataStateError('missing');},resetWalletLoadingState:async()=>{events.push('cleanup');throw Error('cleanup failed');}}});
  await assert.rejects(subject.onSubmit(),/cleanup failed/);
  assert.deepEqual(events,['locked','cleanup']); assert.equal(subject.isSubmitting(),false);
});
const dotk='v2/pages/app/flows/transaction/send-page/components/send-asset/l1/send-dotk/send-dotk.component.ts';
test('Dot.K completion survives destruction of sending component',async()=>{
  const subject=methods(dotk,['onSendClick','ngOnDestroy'],{ERROR_CODES:{EIP1193:{USER_REJECTED:4001}},ERROR_CODES_MESSAGES:{}});
  let callback; const events=[];
  Object.assign(subject,{name:()=>({name:'name.k'}),effectiveRecipient:'recipient',isFormValid:true,walletService:{getCurrentWallet:()=>({})},dotkService:{planTransfer:async()=>({})},walletActionService:{createDotkTransferWalletAction:v=>v,validateAndDoActionAfterApproval:async(a,b,c,complete)=>{callback=complete;subject.ngOnDestroy();return {success:true,isUsingV2Flow:true};}},qrScannerService:{stopScanning:()=>events.push('destroyed')},onTransferSuccess:()=>events.push('success','navigate')});
  await subject.onSendClick(); assert.deepEqual(events,['destroyed']);
  assert.equal(typeof callback,'function'); callback();
  assert.deepEqual(events,['destroyed','success','navigate']);
});
test('approval service invokes success callback only for the current approval',()=>{
  let timer; const events=[];
  const subject=methods('v2/services/approval-flow.service.ts',['setSuccessState'],{setTimeout:fn=>{timer=fn;},ApprovalFlowState:{SUCCESS:'success'},ApprovalDisplayMode:{FLOW_PAGE:'flow'}});
  Object.assign(subject,{currentApprovalConfigSignal:signal({mode:'flow'}),currentApprovalInstanceId:1,completionSignal:signal(null),updateFlowPageConfig:()=>events.push('presented')});
  subject.setSuccessState({},()=>events.push('completed')); timer();
  assert.deepEqual(events,['presented','completed']);
  subject.setSuccessState({},()=>events.push('stale')); subject.currentApprovalInstanceId=2; timer();
  assert.deepEqual(events,['presented','completed']);
});
test('wallet action forwards completion callback and Dot.K uses native button',()=>{
  const source=read('services/wallet-action.service.ts');
  assert.ok(/setSuccessState\(\s*actionResult.result!,\s*onSuccessPresented,\s*result.approvalInstanceId,\s*\)/.test(source), 'Action forwards success callback');
  const html=read('v2/pages/app/flows/transaction/send-page/l1-send-assets-container.component.html');
  assert.ok(/<button\s+type="button"[^>]*\(click\)="dotkClick.emit\(\)"/.test(html), 'Dot.K is a native button');
});
test('older action cannot schedule success after a newer approval opened',()=>{
  let scheduled=false;
  const subject=methods('v2/services/approval-flow.service.ts',['setSuccessState'],{setTimeout:()=>{scheduled=true;},ApprovalFlowState:{SUCCESS:'success'},ApprovalDisplayMode:{FLOW_PAGE:'flow'}});
  Object.assign(subject,{currentApprovalConfigSignal:signal({mode:'flow'}),currentApprovalInstanceId:2});
  subject.setSuccessState({},()=>assert.fail('stale callback'),1);
  assert.equal(scheduled,false);
});
test('approval result carries its originating token through replacement',async()=>{
  const subject=methods('v2/services/approval-flow.service.ts',['showApproval'],{ApprovalFlowState:{APPROVAL:'approval'}});
  Object.assign(subject,{determineDisplayMode:()=> 'flow',displayApproval:()=>{},currentApprovalConfigSignal:signal(null),pendingConfirmationSignal:signal(null),approvalInstanceCounter:0,currentApprovalInstanceId:0});
  const pending=subject.showApproval({});
  subject.currentResolve({isApproved:true});
  subject.currentApprovalInstanceId=2;
  assert.deepEqual(await pending,{isApproved:true,approvalInstanceId:1});
});
test('stale action progress and errors cannot overwrite replacement approval',()=>{
  const subject=methods('v2/services/approval-flow.service.ts',['setProcessingState','setErrorState','updateProgress'],{ApprovalFlowState:{PROCESSING:'processing'},ApprovalDisplayMode:{FLOW_PAGE:'flow'}});
  const current={mode:'flow',state:'processing',progress:4};
  Object.assign(subject,{currentApprovalConfigSignal:signal(current),currentApprovalInstanceId:2});
  subject.setProcessingState(0,1); subject.updateProgress(99,1); subject.setErrorState('old error',1);
  assert.equal(subject.currentApprovalConfigSignal(),current);
});
test('malformed startup error is returned after cleanup instead of entering readiness wait',async()=>{
  const subject=methods('classes/AppWallet.ts',['startListiningToWalletActions'],{isMalformedKaspaRpcResponseError:()=>true,console:{warn(){}}});
  const failure=Error('error processing JSON: missing field `id`'); let cleaned=false;
  Object.assign(subject,{lifecycleGeneration:0,enqueueLifecycle:fn=>fn(),canStart:()=>true,startMonitoring:async()=>{throw failure;},stopMonitoring:async()=>{cleaned=true;}});
  await assert.rejects(subject.startListiningToWalletActions(),error=>error===failure);
  assert.equal(cleaned,true);
});
function startupWallet(initialize) {
  class WalletDisposedError extends Error {}
  const members=['startListiningToWalletActions','startMonitoring','enqueueLifecycle','dispose','beginActionExecution','canStart'];
  if(read('classes/AppWallet.ts').includes('private async initializeMonitoringManager'))members.push('initializeMonitoringManager');
  const subject=methods('classes/AppWallet.ts',members,{WalletDisposedError,isMalformedKaspaRpcResponseError:()=>false,console:{warn(){}},RpcConnectionStatus:{CONNECTED:'connected'}});
  Object.assign(subject,{lifecycleGeneration:0,l2StateGeneration:0,lifecycle:Promise.resolve(),executingAction:false,disposed:false,activeActionsCompletion:Promise.resolve(),disposalController:new AbortController(),monitoringStartupController:new AbortController(),getAddress:()=> 'fixture',releaseReadinessWaiters:()=>{},throwIfDisposed:()=>{if(subject.disposed)throw new WalletDisposedError();},watchSignal:()=>({unsubscribe(){}}),stopMonitoring:async()=>{await subject.mempoolTransactionsManager?.dispose();subject.mempoolTransactionsManager=undefined;},utxoProcessorManager:{},kaspaNetworkActionsService:{getConnectionStatusSignal:()=>()=> 'connected',initMempoolTransactionManager:initialize}});
  return {subject,WalletDisposedError};
}
test('disposal cancels startup connection wait without retaining a lifecycle owner',async()=>{
  let passedSignal;
  const {subject,WalletDisposedError}=startupWallet((address,signal)=>{
    passedSignal=signal;
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new WalletDisposedError()),{once:true}));
  });
  const pending=subject.startListiningToWalletActions();
  await Promise.resolve();
  const rejected=assert.rejects(pending,WalletDisposedError);
  await subject.dispose(); await rejected;
  assert.equal(passedSignal.aborted,true);
});
test('late initialization cleanup finishes before replacement ownership can start',async()=>{
  let finish; const events=[];
  const manager={dispose:async()=>events.push('old unsubscribed')};
  const {subject}=startupWallet(()=>new Promise(resolve=>{finish=resolve;}));
  const pending=subject.startListiningToWalletActions(); await Promise.resolve();
  const disposed=subject.dispose().then(()=>events.push('replacement may subscribe'));
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events,[]);
  finish(manager); await Promise.all([pending,disposed]);
  assert.deepEqual(events,['old unsubscribed','replacement may subscribe']);
});
test('startup begun during validation survives disposal after execution starts',async()=>{
  let finish; let passedSignal; let finishActive;
  const events=[];
  const manager={dispose:async()=>events.push('disposed'),getWalletMempoolTransactionsSignal:()=>()=>undefined};
  const {subject}=startupWallet((address,signal)=>{passedSignal=signal;return new Promise(resolve=>{finish=resolve;});});
  subject.activeActionsCompletion=new Promise(resolve=>{finishActive=resolve;});
  const pending=subject.startListiningToWalletActions(); await Promise.resolve();
  const finishExecution=subject.beginActionExecution();
  const disposed=subject.dispose();
  assert.equal(passedSignal.aborted,false);
  finish(manager); await pending;
  assert.equal(subject.mempoolTransactionsManager,manager);
  finishExecution(); finishActive(); await disposed;
  assert.deepEqual(events,['disposed']);
});
test('initialization resolution followed by microtask disposal transfers or cleans ownership exactly once',async()=>{
  let finish; let disposed;
  let count=0;
  const manager={dispose:async()=>{count++;},getWalletMempoolTransactionsSignal:()=>()=>undefined};
  const {subject}=startupWallet(()=>new Promise(resolve=>{finish=resolve;}));
  const started=subject.startListiningToWalletActions(); await Promise.resolve();
  finish(manager);
  queueMicrotask(()=>{disposed=subject.dispose();});
  await started; await disposed;
  assert.equal(count,1);
});
test('stale saved wallet selection falls back to loaded wallet; empty data still fails',async()=>{
  const subject=methods('services/wallet.service.ts',['selectCurrentWalletFromLocalStorageNullsafe'],{localStorage:{getItem:()=> 'stale',removeItem(){}},LOCAL_STORAGE_KEYS:{CURRENT_SELECTED_WALLET:'selected'}});
  let selected; let loaded=[{getIdWithAccount:()=> 'valid'}];
  Object.assign(subject,{getWalletByIdAndAccount:()=>undefined,getAllWallets:()=>()=>loaded,currentWalletSignal:signal(undefined),selectCurrentWallet:id=>{selected=id;return loaded.find(w=>w.getIdWithAccount()===id);}});
  assert.equal(await subject.selectCurrentWalletFromLocalStorageNullsafe(),true);
  assert.equal(selected,'valid'); loaded=[];
  assert.equal(await subject.selectCurrentWalletFromLocalStorageNullsafe(),false);
});
test('both monitoring manager factories forward cancellation into connection waits',async()=>{
  const file='services/kaspa-netwrok-services/kaspa-network-transactions-manager.service.ts';
  const subject=methods(file,['initMempoolTransactionManager','initUtxoProcessorManager']);
  const controller=new AbortController(); const signals=[];
  subject.connectAndDo=async(fn,attempts,signal)=>{signals.push(signal);};
  await subject.initMempoolTransactionManager('fixture',controller.signal);
  await subject.initUtxoProcessorManager('fixture',controller.signal);
  assert.deepEqual(signals,[controller.signal,controller.signal]);
});
test('Dot.K detail actions have native keyboard controls and accessible names',()=>{
  const html=read('v2/pages/app/home/assets-lists/l1/asset/dotk-asset/dotk-asset.component.html');
  assert.ok(/<button[^>]*aria-label="Back to names"[^>]*\(click\)="goBack\(\)"/.test(html));
  assert.ok(/<button[^>]*aria-label="Open deed in explorer"[^>]*\(click\)="openDeedInExplorer\(\)"/.test(html));
});
