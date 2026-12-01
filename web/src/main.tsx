import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Identity } from '@semaphore-protocol/core';
import { createIdentity, hasIdentity, unlockIdentity } from './identity';
import { audit, castVote, connect, connectAudit, listProposals, register, type Proposal, type Step } from './chain';
import './style.css';

type Application = {id:string; commitment:string; reference:string; decision:string; synthetic_age:number; synthetic_jurisdiction:string; synthetic_screening_clear:boolean};
type Operation = {reference:string; id:string; application_id:string; kind:string; status:string; tx_hash:string|null; actor_wallet:string|null};
async function walletSign(message:string, account:string):Promise<string> {
  if(!window.ethereum)throw new Error('Install a compatible browser wallet.');
  const hex='0x'+Array.from(new TextEncoder().encode(message),b=>b.toString(16).padStart(2,'0')).join('');
  const sign=()=>window.ethereum!.request({method:'personal_sign',params:[hex,account]});
  let result:unknown;
  try { result=await sign(); }
  catch(e) {
    if((e as {code?:number}).code!==4100)throw e;
    // The site is not yet authorised for this account on this network: ask once more, then retry.
    await window.ethereum.request({method:'wallet_requestPermissions',params:[{eth_accounts:{}}]});
    const accounts=await window.ethereum.request({method:'eth_accounts'}) as string[];
    if(!accounts.some(a=>a.toLowerCase()===account.toLowerCase()))throw new Error(`Authorise account ${account} for this site in your wallet, then run zkcg login again.`);
    result=await sign();
  }
  if(typeof result!=='string')throw new Error('Wallet returned no signature.');
  return result;
}
function describe(e:unknown) { try { return JSON.stringify(e)?.slice(0,300)||String(e); } catch { return String(e); } }
type Session = {token:string;address:string;role:'issuer'|'participant';chainId:string};
async function api(path:string, token='', init:RequestInit={}) {
  let response:Response;
  try { response=await fetch(path,{...init,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})}}); }
  catch { throw new Error('Issuer service is unavailable. Check that the local API is running.'); }
  const body=await response.json().catch(()=>null);
  if(!response.ok) throw new Error(body?.error || 'Issuer service is unavailable or returned an unexpected response.');
  if(body===null) throw new Error('Issuer service returned an unexpected response.');
  return body;
}
function App() {
  const [activeSection,setActiveSection]=useState(window.location.hash || '#access');
  useEffect(()=>{const update=()=>setActiveSection(window.location.hash || '#access');window.addEventListener('hashchange',update);return ()=>window.removeEventListener('hashchange',update)},[]);
  const [identity,setIdentity]=useState<Identity|null>(null), [password,setPassword]=useState(''), [address,setAddress]=useState(import.meta.env.VITE_GATE_ADDRESS || ''), [account,setAccount]=useState('');
  const [session,setSession]=useState<Session|null>(null);
  const token=session?.token || '';
  const [decisionFilter,setDecisionFilter]=useState('all');
  const [reference,setReference]=useState(''), [age,setAge]=useState('18'), [jurisdiction,setJurisdiction]=useState('VN'), [clear,setClear]=useState(true);
  const [auditResult,setAuditResult]=useState<{address:string; data:Awaited<ReturnType<typeof audit>>}|null>(null);
  const auditData=auditResult && auditResult.address===address ? auditResult.data : null;
  const [approvalCheck,setApprovalCheck]=useState<{commitment:string; address:string; approved:boolean}|null>(null);
  const [recoveryHash,setRecoveryHash]=useState('');
  const [proveLog,setProveLog]=useState<(Step&{t0:number})[]>([]);
  const [ballotAddress,setBallotAddress]=useState<string|null>(null), [proposals,setProposals]=useState<Proposal[]|null>(null), [choice,setChoice]=useState<Record<number,number>>({}), [voteLog,setVoteLog]=useState<(Step&{t0:number})[]>([]);
  const [pTitle,setPTitle]=useState(''), [pOptions,setPOptions]=useState('yes, no, abstain'), [pMinutes,setPMinutes]=useState('60');
  const logTo=(set:React.Dispatch<React.SetStateAction<(Step&{t0:number})[]>>)=>(st:Step)=>set(log=>{const i=log.findIndex(l=>l.id===st.id);const row={...st,t0:i<0?performance.now():log[i].t0};return i<0?[...log,row]:log.map((l,k)=>k===i?row:l);});
  const [apps,setApps]=useState<Application[]>([]), [ops,setOps]=useState<Operation[]>([]), [message,setMessage]=useState(''), [busy,setBusy]=useState(false);
  const tabs:[string,string][]=[['#access','login'],...(session?.role==='participant'?[['#identity','identity'],['#eligibility','apply'],['#registration','register']] as [string,string][]:[]),...(session?.role==='issuer'?[['#issuer','issuer']] as [string,string][]:[]),['#vote','vote'],['#audit','audit'],['#readme','readme']];
  const current=tabs.some(([href])=>href===activeSection)?activeSection:'#access';
  const go=(href:string)=>{window.location.hash=href;};
  useEffect(()=>{api('/api/ballot').then(b=>setBallotAddress(b.ballotAddress)).catch(()=>setBallotAddress(null));},[]);
  async function loadProposals() { if(!ballotAddress)throw new Error('Ballot is not configured on the issuer service.'); setProposals(await listProposals(ballotAddress)); }
  useEffect(()=>{if(activeSection==='#vote'&&ballotAddress)void run(loadProposals);},[activeSection,ballotAddress]);
  const submit=(fn:()=>Promise<void>)=>(e:React.FormEvent)=>{e.preventDefault();void run(fn);};
  function clearSession() { setProveLog([]);setVoteLog([]);setSession(null);setIdentity(null);setAccount('');setApps([]);setOps([]);setApprovalCheck(null); }
  useEffect(()=>{
    if(!session||!window.ethereum)return;
    const wallet=window.ethereum as typeof window.ethereum & {on?:(event:string,listener:(value:unknown)=>void)=>void;removeListener?:(event:string,listener:(value:unknown)=>void)=>void};
    const invalidate=()=>{void api('/api/auth/logout',session.token,{method:'POST'}).catch(()=>{});clearSession();setMessage('Wallet changed. Sign in again.');};
    const accounts=(value:unknown)=>{if(!Array.isArray(value)||!value.some(a=>typeof a==='string'&&a.toLowerCase()===session.address.toLowerCase()))invalidate();};
    const chain=(value:unknown)=>{try{if(typeof value!=='string'||BigInt(value)!==BigInt(session.chainId))invalidate();}catch{invalidate();}};
    wallet.on?.('accountsChanged',accounts);wallet.on?.('chainChanged',chain);
    return ()=>{wallet.removeListener?.('accountsChanged',accounts);wallet.removeListener?.('chainChanged',chain)};
  },[session]);
  async function signIn() {
    const config=await api('/api/auth/config');
    if(address.toLowerCase()!==String(config.gateAddress).toLowerCase())throw new Error('Gate address does not match the issuer service.');
    const c=await connect(address);
    if((await c.provider.getNetwork()).chainId.toString()!==String(config.chainId))throw new Error('Wallet network does not match the issuer service.');
    const challenge=await api('/api/auth/challenge','',{method:'POST',body:JSON.stringify({address:c.account})});
    let signature:string;
    try { signature=await walletSign(challenge.message,c.account); }
    catch(e) {
      const err=e as {code?:number;message?:string};
      if(err.code===4001)throw new Error('Signature request was rejected in the wallet. Run zkcg login and approve the message.');
      console.error('personal_sign failed',e);
      throw new Error(`Wallet could not sign (${err.code??'no code'}): ${err.message||describe(e)}`);
    }
    const result=await api('/api/auth/verify','',{method:'POST',body:JSON.stringify({id:challenge.id,signature})});
    if(result.role!=='issuer'&&result.role!=='participant')throw new Error('Unexpected account role.');
    setSession({token:result.token,address:result.address,role:result.role,chainId:String(config.chainId)});setAccount(result.address);setMessage(`Signed in as ${result.role}.`);
    go(result.role==='issuer'?'#issuer':'#identity');
  }
  async function run(fn:()=>Promise<void>) { setBusy(true);setMessage('');try{await fn()}catch(e){setMessage(e instanceof Error?e.message:'Unexpected error')}finally{setBusy(false)} }
  async function refresh() { const [a,o]=await Promise.all([api('/api/admin/applications',token),api('/api/admin/operations',token)]);setApps(a);setOps(o); }
  async function issuerAction(id:string, action:'approve'|'revoke') {
    let result;
    try { result=await api(`/api/admin/applications/${id}/${action}`,token,{method:'POST'}); }
    catch(error) { try { await refresh(); } catch { /* Keep the original submission error visible. */ } throw error; }
    const status=`${action==='approve'?'Approval':'Revocation'} ${result.status}: ${result.txHash}`;
    try { await refresh(); setMessage(status); }
    catch { setMessage(`${status}. Unable to refresh operations; load applications again before taking further action.`); }
  }
  async function logout() { try{await api('/api/auth/logout',token,{method:'POST'})}finally{clearSession()} setMessage('Signed out.'); go('#access'); }
  const commands:Command[]=[
    ...(session?[]:[{name:'/login',desc:'sign in with your wallet',run:()=>go('#access')}]),
    ...(session?.role==='participant'?[
      {name:'/identity',desc:'create or unlock your identity',run:()=>go('#identity')},
      {name:'/apply',desc:'submit synthetic eligibility details',run:()=>go('#eligibility')},
      {name:'/register',desc:'check approval and register with a proof',run:()=>go('#registration')}]:[]),
    ...(session?.role==='issuer'?[{name:'/issuer',desc:'review applications and chain operations',run:()=>go('#issuer')}]:[]),
    {name:'/vote',desc:'anonymous ballot: proposals, tallies, vote',run:()=>go('#vote')},
    {name:'/audit',desc:'public roots and events',run:()=>go('#audit')},
    {name:'/readme',desc:'privacy caveats',run:()=>go('#readme')},
    ...(session?[{name:'/whoami',desc:'show your role and address',run:()=>setMessage(`${session.role} ${session.address}`)},
      {name:'/logout',desc:'end this session',run:()=>{if(!busy)void run(logout)}}]:[]),
  ];
  const network=import.meta.env.VITE_CHAIN_ID==='11155111'?'sepolia':'local';
  const recoverable=(o:Operation)=>!o.tx_hash&&['unknown','preparing'].includes(o.status);
  return <div className="term-shell">
    <nav className="tabbar" aria-label="Sections">
      <a className="tab brand" href="#readme"><span className="brand-mark">ZK</span>zkcg</a>
      {tabs.map(([href,label])=><a key={href} className="tab" href={href} aria-current={current===href?'page':undefined}>{label}</a>)}
      <span className="net"><button type="button" className="hint" aria-label="Show commands" onClick={()=>window.dispatchEvent(new Event('zkcg:palette'))}><kbd>/</kbd><span> commands</span></button><span className="status-dot"/>{network}</span>
    </nav>
    <main className="term" id={current.slice(1)}>
      {current==='#access' && <form onSubmit={submit(async()=>{if(session)await logout();else await signIn();})}>
        <L c># sign in with your wallet</L>
        <L><Field flag="--gate" label="Gate contract address"><input value={address} disabled={!!session} onChange={e=>{setAddress(e.target.value);setApprovalCheck(null);setAuditResult(null)}} placeholder="0x…" spellCheck={false}/></Field></L>
        {session&&<L className="out">{session.role} {session.address}</L>}
        <L><button className={session?'cmd secondary':'cmd'} disabled={busy||!address}>{session?'zkcg logout':'zkcg login'}</button></L>
      </form>}

      {current==='#identity' && <form onSubmit={submit(async()=>{const id=hasIdentity()?await unlockIdentity(password):await createIdentity(password);setIdentity(id);setApprovalCheck(null);setPassword('');setMessage('Identity unlocked on this device.');go('#eligibility');})}>
        <L c># identity is encrypted on this device</L>
        <L><Field flag="--passphrase" label="Identity passphrase, at least 12 characters"><input type="password" value={password} onChange={e=>setPassword(e.target.value)} autoComplete="off" placeholder="min 12 chars"/></Field></L>
        <L><button className="cmd" disabled={busy}>{hasIdentity()?'zkcg identity unlock':'zkcg identity create'}</button></L>
        {identity&&<><L c># public commitment</L><L><code>{identity.commitment.toString()}</code></L></>}
      </form>}

      {current==='#eligibility' && <form onSubmit={submit(async()=>{if(!identity)return;const result=await api('/api/applications',token,{method:'POST',body:JSON.stringify({commitment:identity.commitment.toString(),reference,age:Number(age),jurisdiction,screeningClear:clear})});setMessage(`Application ${result.id}: ${result.decision}. Takes effect after the issuer transaction confirms.`);if(result.decision==='approved')go('#registration');})}>
        <L c># synthetic details only</L>
        <L><Field flag="--ref" label="Private reference"><input value={reference} onChange={e=>setReference(e.target.value)} placeholder="demo-ref"/></Field></L>
        <L><Field flag="--age" label="Synthetic age"><input type="number" value={age} onChange={e=>setAge(e.target.value)}/></Field></L>
        <L><Field flag="--jurisdiction" label="Jurisdiction code"><input value={jurisdiction} onChange={e=>setJurisdiction(e.target.value)} maxLength={2}/></Field></L>
        <L><label className="flag-check"><input type="checkbox" checked={clear} onChange={e=>setClear(e.target.checked)}/><span>--screening-clear</span></label></L>
        {!identity&&<L c># unlock your identity first</L>}
        <L><button className="cmd" disabled={!identity||busy}>zkcg apply</button></L>
      </form>}

      {current==='#registration' && session && <div>
        <L c># requires issuer approval on chain</L>
        <L><button className="cmd secondary" disabled={busy||!identity||!address} onClick={()=>run(async()=>{if(!identity)return;setApprovalCheck(null);const {gate}=await connectAudit(address);const approved=await gate.approved(identity.commitment);setApprovalCheck({commitment:identity.commitment.toString(),address,approved});})}>zkcg approval status</button>
          {approvalCheck&&identity&&approvalCheck.commitment===identity.commitment.toString()&&approvalCheck.address===address&&<span className="out" role="status"> {approvalCheck.approved?'approved':'not approved'}</span>}</L>
        <L><button className="cmd secondary" disabled={busy||!address} onClick={()=>run(async()=>{const c=await connect(address);setAccount(c.account);setMessage(`Wallet connected: ${c.account}`)})}>zkcg wallet connect</button></L>
        {account&&<L className="out">wallet {account}</L>}
        <L><button className="cmd" disabled={busy||!identity||!address} onClick={()=>run(async()=>{if(!identity)return;const c=await connect(address);if(c.account.toLowerCase()!==session.address.toLowerCase())throw new Error('Wallet account changed. Sign in again.');setAccount(c.account);setProveLog([]);const hash=await register(c.gate,c.semaphore,identity,c.account,st=>setProveLog(log=>{const i=log.findIndex(l=>l.id===st.id);const row={...st,t0:i<0?performance.now():log[i].t0};return i<0?[...log,row]:log.map((l,k)=>k===i?row:l);}));setMessage(`Registration confirmed: ${hash}`)})}>zkcg register --prove</button></L>
        {proveLog.map(l=><L key={l.id} className={`step ${l.state}`}><StepLine step={l}/></L>)}
      </div>}

      {current==='#issuer' && <div>
        {ballotAddress&&<form onSubmit={submit(async()=>{const options=pOptions.split(',').map(o=>o.trim()).filter(Boolean);const r=await api('/api/admin/proposals',token,{method:'POST',body:JSON.stringify({title:pTitle,options,durationMinutes:Number(pMinutes)})});setPTitle('');setMessage(`Proposal #${r.proposalId} created. Members can vote on the vote tab.`);setProposals(null);})}>
          <L c># new proposal</L>
          <L><Field flag="--title" label="Proposal title"><input value={pTitle} onChange={e=>setPTitle(e.target.value)} placeholder="Raise the deposit cap?" maxLength={200}/></Field></L>
          <L><Field flag="--options" label="Options, comma separated"><input value={pOptions} onChange={e=>setPOptions(e.target.value)}/></Field></L>
          <L><Field flag="--minutes" label="Voting window in minutes"><input type="number" min={1} value={pMinutes} onChange={e=>setPMinutes(e.target.value)}/></Field></L>
          <L><button className="cmd" disabled={busy||!pTitle.trim()}>zkcg proposal create</button></L>
          <L/>
        </form>}
        <L c># review applications</L>
        <L><button className="cmd secondary" disabled={busy} onClick={()=>run(refresh)}>zkcg apps list</button>
          {apps.length>0&&<label className="filter"><span>--decision</span><select value={decisionFilter} onChange={e=>setDecisionFilter(e.target.value)}><option value="all">all</option><option value="approved">approved</option><option value="rejected">rejected</option></select></label>}</L>
        {apps.length>0&&<Block><table><thead><tr><th>reference</th><th>screening</th><th>decision</th><th>action</th></tr></thead>
          <tbody>{apps.filter(a=>decisionFilter==='all'||a.decision===decisionFilter).map(a=><tr key={a.id}><td>{a.reference}</td><td>{a.synthetic_age} · {a.synthetic_jurisdiction} · {a.synthetic_screening_clear?'clear':'flagged'}</td><td>{a.decision}</td>
            <td><button className="cmd" disabled={busy||a.decision!=='approved'} onClick={()=>run(()=>issuerAction(a.id,'approve'))}>approve</button> <button className="cmd secondary" disabled={busy||a.decision!=='approved'} onClick={()=>run(()=>issuerAction(a.id,'revoke'))}>revoke</button></td></tr>)}</tbody></table></Block>}
        {ops.length>0&&<><L c># chain operations</L>
          {ops.some(recoverable)&&<L><Field flag="--tx-hash" label="Transaction hash for recovery"><input value={recoveryHash} onChange={e=>setRecoveryHash(e.target.value)} placeholder="0x…" spellCheck={false}/></Field></L>}
          <Block><table><thead><tr><th>reference</th><th>op</th><th>issuer</th><th>status</th><th>tx</th><th/></tr></thead>
            <tbody>{ops.map(o=><tr key={o.id}><td>{o.reference}</td><td>{o.kind}</td><td><code>{o.actor_wallet||'not recorded'}</code></td><td>{o.status}</td><td><code>{o.tx_hash||'no hash; investigate'}</code></td>
              <td><button className="cmd secondary" disabled={busy||!o.tx_hash} onClick={()=>run(async()=>{const result=await api(`/api/admin/operations/${o.id}/reconcile`,token,{method:'POST'});setMessage(`Operation ${result.status}`);await refresh()})}>reconcile</button> {recoverable(o)&&<button className="cmd secondary" disabled={busy||!recoveryHash} onClick={()=>run(async()=>{await api(`/api/admin/operations/${o.id}/attach`,token,{method:'POST',body:JSON.stringify({txHash:recoveryHash})});setRecoveryHash('');setMessage('Transaction attached; reconcile its receipt.');await refresh()})}>attach</button>}</td></tr>)}</tbody></table></Block></>}
      </div>}

      {current==='#vote' && <div>
        <L c># anonymous ballot · one vote per approved member per proposal</L>
        <L c># votes are relayed: your wallet is never used, so it cannot be linked to your vote</L>
        {!ballotAddress?<L c># ballot is not configured on the issuer service</L>:<>
        <L><button className="cmd secondary" disabled={busy} onClick={()=>run(loadProposals)}>zkcg proposals list</button></L>
        {proposals?.length===0&&<L c># no proposals yet</L>}
        {proposals?.map(p=><React.Fragment key={p.id}>
          <L/>
          <L><span className="out">#{p.id}</span> {p.title} <span className="cm">· {p.open?`open until ${new Date(p.deadline*1000).toLocaleString()}`:'closed'}</span></L>
          <Block><table><thead><tr><th>option</th><th>votes</th><th/></tr></thead><tbody>{p.options.map((o,i)=>{const total=p.tallies.reduce((a,b)=>a+b,0);return <tr key={i}><td>{i} · {o}</td><td>{p.tallies[i]}</td><td className="bar-cell"><span className="bar" style={{width:`${total?Math.round(100*p.tallies[i]/total):0}%`}}/></td></tr>;})}</tbody></table></Block>
          {p.open&&<L>
            <label className="filter flush"><span>--option</span><select aria-label={`Option for proposal ${p.id}`} value={choice[p.id]??0} onChange={e=>setChoice(c=>({...c,[p.id]:Number(e.target.value)}))}>{p.options.map((o,i)=><option key={i} value={i}>{o}</option>)}</select></label>
            {' '}<button className="cmd" disabled={busy||!identity} onClick={()=>run(async()=>{if(!identity)return;setVoteLog([]);try{const hash=await castVote(address,ballotAddress,identity,p.id,choice[p.id]??0,body=>api('/api/relay/vote','',{method:'POST',body:JSON.stringify(body)}),logTo(setVoteLog));setMessage(`Vote counted: ${hash}`);}finally{await loadProposals().catch(()=>{});}})}>zkcg vote {p.id}</button>
          </L>}
        </React.Fragment>)}
        {!identity&&proposals&&proposals.some(p=>p.open)&&<L c># unlock your identity (participant login → identity) to vote</L>}
        {voteLog.map(l=><L key={l.id} className={`step ${l.state}`}><StepLine step={l}/></L>)}
        </>}
      </div>}

      {current==='#audit' && <div>
        <L c># public roots and events</L>
        <L><button className="cmd secondary" disabled={busy||!address} onClick={()=>run(async()=>{setAuditResult(null);const c=await connectAudit(address);setAuditResult({address,data:await audit(c.gate,c.semaphore)});})}>zkcg audit</button></L>
        {auditData&&<><L className="out">root <Short v={String(auditData.root)}/></L><L c># {auditData.active} active members · {auditData.size} leaf slots</L>
          {auditData.events.length===0?<L c># no events yet</L>:<Block><table><thead><tr><th>event</th><th>public data</th><th>block</th><th>tx</th></tr></thead>
            <tbody>{auditData.events.map(e=><tr key={e.id}><td>{e.name}</td><td>{e.description.split(/(\s+)/).map((t,i)=>t.replace(/;$/,'').length>16?<span key={i} className="nw"><Short v={t.replace(/;$/,'')}/>{t.endsWith(';')?';':''}</span>:t)}</td><td>{e.block}</td><td><Short v={e.tx}/></td></tr>)}</tbody></table></Block>}</>}
      </div>}

      {current==='#readme' && <div>
        <L c># zk compliance gate · research prototype</L>
        {address&&<L c># gate <Short v={address}/></L>}
        {ballotAddress&&<L c># ballot <Short v={ballotAddress}/></L>}
        <L c># login → identity → apply → register</L>
        <L/>
        <L c># synthetic screening only; not certified KYC/AML</L>
        <L c># the issuer sees your sign-in wallet and application</L>
        <L c># wallet activity is public</L>
        <L c># one-member groups offer no anonymity</L>
        <L c># lost identities or passphrases cannot be recovered</L>
      </div>}

      {message&&<L className="out" role="status">&gt; <Linked text={message}/></L>}
      <L><span className="cursor" aria-hidden="true"/></L>
    </main>
    <Palette commands={commands}/>
  </div>
}
type Command={name:string;desc:string;run:()=>void};
function Palette({commands}:{commands:Command[]}) {
  const [open,setOpen]=useState(false),[q,setQ]=useState(''),[sel,setSel]=useState(0);
  const input=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      const t=e.target as HTMLElement;
      if(e.key==='/'&&!open&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!['INPUT','TEXTAREA','SELECT'].includes(t.tagName)&&!t.isContentEditable){e.preventDefault();setQ('');setSel(0);setOpen(true);}
    };
    const show=()=>{setQ('');setSel(0);setOpen(true);};
    window.addEventListener('keydown',key);window.addEventListener('zkcg:palette',show);
    return ()=>{window.removeEventListener('keydown',key);window.removeEventListener('zkcg:palette',show)};
  },[open]);
  useEffect(()=>{if(open)input.current?.focus()},[open]);
  if(!open)return null;
  const term=q.replace(/^\//,'').toLowerCase();
  const list=commands.filter(c=>c.name.slice(1).includes(term)||c.desc.includes(term));
  const pick=(c?:Command)=>{setOpen(false);c?.run();};
  return <div className="palette" role="dialog" aria-label="Commands" onMouseDown={e=>{if(e.target===e.currentTarget)setOpen(false)}}>
    <div className="palette-box">
      <label className="palette-in"><span aria-hidden="true">/</span><input ref={input} value={q} aria-label="Filter commands" spellCheck={false} placeholder="type a command"
        role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={list[sel]?`cmd-${sel}`:undefined}
        onChange={e=>{setQ(e.target.value);setSel(0)}}
        onKeyDown={e=>{
          if(e.key==='Escape'){e.preventDefault();setOpen(false)}
          else if(e.key==='ArrowDown'){e.preventDefault();setSel(i=>Math.min(i+1,list.length-1))}
          else if(e.key==='ArrowUp'){e.preventDefault();setSel(i=>Math.max(i-1,0))}
          else if(e.key==='Enter'){e.preventDefault();pick(list[sel])}
          else if(e.key==='Backspace'&&!q)setOpen(false);
        }}/></label>
      <ul id="palette-list" role="listbox">
        {list.map((c,i)=><li key={c.name} id={`cmd-${i}`} role="option" aria-selected={i===sel} onMouseEnter={()=>setSel(i)} onClick={()=>pick(c)}><span>{c.name}</span><span>{c.desc}</span></li>)}
        {list.length===0&&<li className="none"># no matching command</li>}
      </ul>
      <div className="palette-hint">↑↓ select · enter run · esc close</div>
    </div>
  </div>;
}
function StepLine({step}:{step:Step&{t0:number}}) {
  const [now,setNow]=useState(performance.now());
  useEffect(()=>{if(step.state!=='run')return;const t=setInterval(()=>setNow(performance.now()),100);return ()=>clearInterval(t);},[step.state]);
  const secs=((step.ms??now-step.t0)/1000).toFixed(1);
  const mark=step.state==='ok'?'ok':step.state==='fail'?'failed':'…';
  return <><span aria-hidden="true">{step.state==='run'?'~ ':'> '}</span>{step.text} <span className="step-mark">{mark}</span> <span className="step-time">{secs}s</span></>;
}
function Short({v}:{v:string}) {
  const [copied,setCopied]=useState(false);
  const short=v.length>16?`${v.slice(0,v.startsWith('0x')?6:4)}…${v.slice(-4)}`:v;
  const url=explorer(v);
  return <><button type="button" className="short" title={v} aria-label={`${v}, copy`} onClick={()=>{void navigator.clipboard?.writeText(v).then(()=>{setCopied(true);setTimeout(()=>setCopied(false),1200)}).catch(()=>{})}}>{copied?'copied':short}</button>{url&&<a className="ext" href={url} target="_blank" rel="noreferrer" aria-label={`Open ${short} on Etherscan`}>↗</a>}</>;
}
/** Sepolia only: link transaction hashes and addresses to the public explorer. */
function explorer(v:string) {
  if(import.meta.env.VITE_CHAIN_ID!=='11155111')return null;
  if(/^0x[0-9a-fA-F]{64}$/.test(v))return `https://sepolia.etherscan.io/tx/${v}`;
  if(/^0x[0-9a-fA-F]{40}$/.test(v))return `https://sepolia.etherscan.io/address/${v}`;
  return null;
}
function Linked({text}:{text:string}) {
  return <>{text.split(/(0x[0-9a-fA-F]{64}|0x[0-9a-fA-F]{40})/).map((t,i)=>explorer(t)?<Short key={i} v={t}/>:t)}</>;
}
function L({c,className,role,children}:{c?:boolean;className?:string;role?:string;children?:React.ReactNode}) {
  return <div className={['ln',c&&'cm',className].filter(Boolean).join(' ')} role={role}><div className="lc">{children}</div></div>;
}
function Field({flag,label,children}:{flag:string;label:string;children:React.ReactElement<{'aria-label'?:string;onKeyDown?:React.KeyboardEventHandler<HTMLInputElement>}>}) {
  // Submit on Enter explicitly, in case an extension (e.g. a password manager) blocks the browser's implicit form submission.
  const onKeyDown=(e:React.KeyboardEvent<HTMLInputElement>)=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&e.currentTarget.form){e.preventDefault();e.currentTarget.form.requestSubmit();}};
  return <label className="flag"><span aria-hidden="true">{flag}</span>{React.cloneElement(children,{'aria-label':label,onKeyDown})}</label>;
}
function Block({children}:{children:React.ReactNode}) {
  return <div className="ln"><div className="lc table">{children}</div></div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
