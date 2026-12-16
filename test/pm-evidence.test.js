import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {ciEvidence,codexEvidence,threadEvidence,collectSnapshot,REPO,pmPairing,decisionValidity,validateOverlay,buildQueue,prMeta} from '../scripts/pm-evidence.js';
const sha='a'.repeat(40), old='b'.repeat(40);
const run=(id,head_sha=sha,conclusion='success')=>({id,head_sha,event:'pull_request',name:'CI',status:'completed',conclusion,created_at:'2026-12-10T00:00:00Z'});
const marker=(s=sha)=>({id:123,user:{login:'chatgpt-codex-connector[bot]',type:'Bot'},body:'<!-- codex-review-state:v1 '+JSON.stringify({code_review:{commit_sha:s,status:'completed',has_any_findings:false,has_unresolved_findings:false}})+' -->'});
test('latest exact-head CI is used; stale, partial and failed runs never become success',()=>{
  assert.equal(ciEvidence({total_count:2,workflow_runs:[run(1),run(2,sha,'failure')]},sha,'pull_request').conclusion,'failure');
  assert.equal(ciEvidence({total_count:1,workflow_runs:[run(1,old)]},sha,'pull_request').state,'unknown');
  assert.equal(ciEvidence({total_count:2,workflow_runs:[run(1)]},sha,'pull_request').state,'unknown');
});
test('Codex must be unique, trusted and exact-head',()=>{
  assert.equal(codexEvidence([marker()],sha).state,'completed');
  assert.equal(codexEvidence([marker(old)],sha).state,'unknown');
  assert.equal(codexEvidence([marker(),marker()],sha).state,'unknown');
  assert.equal(codexEvidence([{...marker(),user:{login:'someone',type:'User'}}],sha).state,'unknown');
  assert.throws(()=>codexEvidence([marker(),...Array(99).fill({})],sha));
});
test('thread pagination and unknown data are not clean',()=>{
  const data={data:{repository:{pullRequest:{reviewThreads:{pageInfo:{hasNextPage:false},nodes:[{isResolved:false},{isResolved:true}]}}}}};
  assert.equal(threadEvidence(data).unresolved,1);
  data.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage=true;
  assert.equal(threadEvidence(data).state,'unknown');
  assert.equal(threadEvidence({errors:[{}]}).state,'unknown');
});
test('read failure remains visible, other PRs are checked, no auto approval',()=>{
  const read=path=>{
    if(path.endsWith('/commits/main'))return {sha:old};
    if(path.includes('/pulls?'))return [{number:1},{number:2}];
    if(path.endsWith('/pulls/1'))throw Error('unavailable');
    if(path.endsWith('/pulls/2'))return {number:2,state:'open',draft:false,mergeable:true,head:{sha,repo:{full_name:REPO}},base:{sha:old,ref:'main'}};
    if(path.includes('/runs?'))return {total_count:0,workflow_runs:[]};
    if(path.includes('/comments?'))return [marker()];
    throw Error('unexpected');
  };
  const snapshot=collectSnapshot(read,()=>({errors:[{}]}));
  assert.equal(snapshot.pullRequests[0].state,'unknown');
  assert.equal(snapshot.pullRequests[1].codex.state,'completed');
  assert.equal(snapshot.pullRequests[1].independentReview,'PM_REQUIRED');
  assert.equal(snapshot.decision,'PM_REQUIRED');
});
test('incomplete PR inventory fails closed',()=>{
  const snapshot=collectSnapshot(path=>path.endsWith('/commits/main')?{sha}:path.includes('/runs?')?{total_count:0,workflow_runs:[]}:Array(100).fill({number:1}),()=>null);
  assert.equal(snapshot.pullRequests.state,'unknown');
});

// ---- PM queue (stage 1) ----
const jb=o=>'\n```json\n'+JSON.stringify(o)+'\n```\n';
const cm=(id,body,assoc='OWNER')=>({id,author_association:assoc,body,created_at:'2026-12-13T00:00:00Z'});
const req=(id,rid='FORM-X-1',head=sha)=>cm(id,'## PM_REQUEST — '+rid+': t'+jb({pm_request:1,id:rid,head,type:'merge',pr:5}));
const dec=(id,word='APPROVE',head=sha,rid='FORM-X-1',extra={})=>cm(id,'## PM_DECISION — '+rid+': '+word+jb({pm_decision:1,id:rid,head,...extra}));
test('pmPairing: owner only, request/decision pairing, order, duplicates',()=>{
  assert.equal(pmPairing([req(1,'FORM-X-1'),{...dec(2),author_association:'NONE'}]).requests[0].decision,null);
  assert.deepEqual(pmPairing([{...req(1),author_association:'MEMBER'}]).requests,[]);
  assert.equal(pmPairing([cm(1,{})]).requests.length,0);
  const one=pmPairing([req(1)]);
  assert.equal(one.state,'OBSERVED'); assert.equal(one.requests[0].decision,null); assert.equal(one.requests[0].head,sha);
  const both=pmPairing([req(1),dec(2)]).requests[0];
  assert.deepEqual([both.commentId,both.decision.commentId,both.decision.decision,both.decision.head],[1,2,'APPROVE',sha]);
  assert.equal(pmPairing([dec(1),req(2)]).requests[0].decision,null);
  const dup=pmPairing([req(1),req(3),dec(2,'REJECT'),dec(4,'HOLD'),dec(5,'APPROVE')]).requests;
  assert.equal(dup.length,1); assert.equal(dup[0].commentId,3); assert.equal(dup[0].decision.commentId,5);
  assert.equal(pmPairing([req(1),dec(2,'MAYBE')]).requests[0].decision.decision,'UNKNOWN');
  assert.equal(pmPairing([req(1),dec(2,'APPROVE',sha,'FORM-X-1',{request_comment:9})]).requests[0].decision,null);
});
test('pmPairing: broken JSON, 100 comments, no raw bodies',()=>{
  const broken=cm(2,'## PM_DECISION — FORM-X-1: APPROVE\n```json\n{"pm_decision":1,\n```');
  const r=pmPairing([req(1),broken]).requests[0];
  assert.equal(r.decision.decision,'APPROVE'); assert.equal(r.decision.head,null);
  const typed=pmPairing([req(1),dec(2,'APPROVE','zz',undefined,{request_comment:'1'})]).requests[0].decision;
  assert.equal(typed.head,null); assert.equal(typed.requestComment,null);
  assert.equal(pmPairing(Array.from({length:100},(_,i)=>req(i+1))).state,'UNKNOWN');
  assert.equal(pmPairing('x').state,'UNKNOWN');
  assert.equal(pmPairing([cm(1,'PM_REQUEST FORM-X-1 secret-token-123')]).state,'OBSERVED');
  assert.ok(!JSON.stringify(pmPairing([cm(1,'PM_REQUEST FORM-X-1 secret-token-123'),dec(2)])).includes('secret-token'));
});
test('decisionValidity: stale head is not current',()=>{
  assert.equal(decisionValidity({decision:{head:sha}},sha),'CURRENT');
  assert.equal(decisionValidity({decision:{head:old}},sha),'STALE');
  assert.equal(decisionValidity({decision:{head:null}},sha),'UNKNOWN');
  assert.equal(decisionValidity({decision:null},sha),'UNKNOWN');
});
test('validateOverlay drops and counts bad parts, never throws',()=>{
  const r=validateOverlay({evil:1,ownerStop:{state:'NOT_OBSERVED',note:'x'.repeat(301),zz:1},
    prs:{'49':{risk:'Z',independentReview:{state:'PASS',head:'nope'},dependsOn:Array(31).fill('a'),ci:'PASS',head:old},'x':{}},
    pipeline:[{order:'1',name:'n',risk:'H',state:'s'}],ownerActions:'bad'});
  assert.ok(r.overlayIssues>=8);
  assert.equal(r.overlay.prs['49'].risk,'UNKNOWN');
  assert.equal(r.overlay.prs['49'].independentReview.head,null);
  assert.equal('ci' in r.overlay.prs['49'],false); assert.equal('head' in r.overlay.prs['49'],false);
  assert.equal(r.overlay.ownerStop.note,null);
  assert.equal(r.overlay.prs['49'].dependsOn,undefined); assert.ok(r.overlay.prs['49'].invalid.includes('dependsOn'));
  assert.equal(validateOverlay(null).overlayIssues,0);
  assert.equal(validateOverlay([1]).overlayIssues,1);
  assert.equal(validateOverlay({prs:{'1':{independentReview:{state:'MAYBE'}}}}).overlay.prs['1'].independentReview.state,'UNKNOWN');
});
const okPr=(over={})=>({number:5,head:sha,base:old,draft:false,mergeable:true,ci:{state:'completed',conclusion:'success',runId:7},
  codex:{state:'completed',unresolved:false,commentId:8},threads:{state:'observed',unresolved:0},independentReview:'PM_REQUIRED',...over});
const snap=(pr)=>({schema:1,finishedAt:'t',main:{sha:old,ci:{state:'completed',conclusion:'success',runId:3}},pullRequests:[pr],mainChangedDuringRead:false});
const ovr={ownerStop:{state:'NOT_OBSERVED'},prs:{'5':{risk:'L',independentReview:{state:'PASS',evidence:'e',head:sha},dependsOn:[],blocked:null,uxReview:{state:'NOT_APPLICABLE'}}}};
const pair={5:pmPairing([req(1),dec(2)])};
const q=(pr,o={})=>buildQueue(snap(pr),{overlay:ovr,pairings:pair,...o}).pullRequests[0];
test('buildQueue: mergeCandidate only when every gate passes',()=>{
  const g=q(okPr()); assert.equal(g.mergeCandidate,true); assert.equal(g.gates.independentReview,'CLAIMED'); assert.deepEqual(g.candidateBlockers,[]);
  assert.ok(Object.entries(g.gates).every(([k,x])=>k==='independentReview'||x==='PASS'));
  assert.equal(q(okPr({ci:{state:'unknown'}})).mergeCandidate,false);
  assert.equal(q(okPr({ci:{state:'in_progress',conclusion:null}})).gates.ci,'PENDING');
  assert.equal(q(okPr({ci:{state:'completed',conclusion:'failure'}})).gates.ci,'FAIL');
  assert.equal(q(okPr({codex:{state:'completed',unresolved:true}})).gates.codex,'FAIL');
  assert.equal(q(okPr({codex:{state:'running'}})).gates.codex,'PENDING');
  assert.equal(q(okPr({threads:{state:'unknown'}})).gates.threads,'UNKNOWN');
  assert.equal(q(okPr({threads:{state:'observed',unresolved:2}})).mergeCandidate,false);
  assert.equal(q(okPr({mergeable:null})).gates.conflict,'UNKNOWN');
  assert.equal(q(okPr({mergeable:false})).mergeCandidate,false);
  assert.equal(q(okPr({draft:true})).mergeCandidate,false);
  assert.equal(q(okPr(),{pairings:{5:pmPairing([req(1),dec(2,'APPROVE',old)])}}).mergeCandidate,false);
  assert.equal(q(okPr(),{pairings:{5:pmPairing([req(1),dec(2,'APPROVE',old)])}}).pm.requests[0].decision.validity,'STALE');
  assert.equal(q(okPr(),{pairings:{5:pmPairing([req(1)])}}).gates.decisionCurrent,'PENDING');
  assert.equal(q(okPr(),{pairings:{5:pmPairing([req(1),dec(2,'REJECT')])}}).mergeCandidate,false);
  assert.equal(q(okPr(),{overlay:null}).mergeCandidate,false);
});
test('buildQueue: stale independent review is UNKNOWN; overlay cannot override facts',()=>{
  const r=q(okPr({head:old}),{pairings:{5:pmPairing([req(1,'FORM-X-1',old),dec(2,'APPROVE',old)])}});
  assert.equal(r.independentReview.state,'UNKNOWN'); assert.equal(r.independentReview.staleHead,true); assert.equal(r.mergeCandidate,false);
  const o=buildQueue(snap(okPr({ci:{state:'completed',conclusion:'failure'}})),{overlay:{...ovr,prs:{'5':{...ovr.prs['5'],ci:'PASS',head:old,codex:'PASS'}}},pairings:pair});
  assert.equal(o.pullRequests[0].ci,'FAIL'); assert.equal(o.pullRequests[0].head,sha); assert.ok(o.overlayIssues>=3);
  assert.ok(o.pullRequests[0].claimed.includes('independentReview'));
});
test('buildQueue: unknown inventory, next action, authority, bridge, meta',()=>{
  const u=buildQueue({schema:1,finishedAt:'t',main:{state:'unknown'},pullRequests:{state:'unknown'}});
  assert.equal(u.pullRequests,'UNKNOWN'); assert.equal(u.wip.openClaudePrs,'UNKNOWN'); assert.equal(u.main.ci,'UNKNOWN'); assert.equal(u.main.sha,null);
  assert.deepEqual(u.bridge,{state:'UNKNOWN',reason:'not_collected'}); assert.match(u.authority,/統合の許可ではない/); assert.equal(u.schema,'form-pm-queue/1');
  const n=q(okPr(),{overlay:null,pairings:{5:pmPairing([req(1)])}}).next; assert.deepEqual(n,{actor:'PM',action:'FORM-X-1 に回答（コメント 1）'});
  assert.deepEqual(q(okPr(),{overlay:null,pairings:{}}).next,{actor:'UNKNOWN',action:'PM コメントを取得できない（not_collected）。取り直す'});
  const m=prMeta({title:'t'.repeat(200),head:{ref:'bad branch'},mergeable_state:'weird'});
  assert.equal(m.title.length,120); assert.equal(m.branch,null); assert.equal(m.mergeableState,null);
  assert.equal(prMeta({head:{ref:'claude/a-b_1.x'}}).branch,'claude/a-b_1.x');
});
test('collectSnapshot: observe feeds the queue without changing the snapshot',()=>{
  const read=path=>{
    if(path.endsWith('/commits/main'))return {sha:old};
    if(path.includes('/pulls?'))return [{number:2}];
    if(path.endsWith('/pulls/2'))return {number:2,title:'T',state:'open',draft:false,mergeable:true,mergeable_state:'clean',head:{sha,ref:'claude/x',repo:{full_name:REPO}},base:{sha:old,ref:'main'}};
    if(path.includes('/runs?'))return {total_count:0,workflow_runs:[]};
    if(path.includes('/comments?'))return [marker()];
    throw Error('unexpected');
  };
  const seen=[]; const t=()=>'t';
  const a=collectSnapshot(read,()=>null,t,(n,i)=>seen.push([n,i.title,i.branch,i.mergeableState,i.comments.length]));
  assert.deepEqual(seen,[[2,'T','claude/x','clean',1]]);
  assert.deepEqual(a,collectSnapshot(read,()=>null,t));
  assert.doesNotThrow(()=>collectSnapshot(read,()=>null,t,()=>{throw Error('x')}));
});

test('pmPairing: REVISE, legacy header-only answers, mixed formats',()=>{
  assert.equal(pmPairing([req(1),dec(2,'REVISE')]).requests[0].decision.decision,'REVISE');
  assert.equal(pmPairing([req(1),dec(2,'REVISE',sha,'FORM-X-1',{decision:'APPROVE'})]).requests[0].decision.decision,'UNKNOWN');
  assert.equal(pmPairing([req(1),dec(2,'REVISE',sha,'FORM-X-1',{decision:'REVISE'})]).requests[0].decision.decision,'REVISE');
  const legacyDec=id=>cm(id,'## PM_DECISION — FORM-X-1: APPROVE（条件つき）\n本文');
  const l=pmPairing([cm(1,'## PM_REQUEST — FORM-X-1: 題\n本文'),legacyDec(2)]).requests;
  assert.equal(l.length,1); assert.equal(l[0].decision.decision,'APPROVE'); assert.equal(l[0].decision.head,null);
  assert.equal(decisionValidity(l[0],sha),'UNKNOWN');
  const mixed=pmPairing([req(1),legacyDec(2),dec(3,'HOLD')]).requests;
  assert.equal(mixed.length,1); assert.equal(mixed[0].decision.commentId,3); assert.equal(mixed[0].decision.decision,'HOLD');
  const qq=buildQueue(snap(okPr()),{overlay:null,pairings:{5:{state:'OBSERVED',requests:l}}}).pullRequests[0];
  // A legacy answer cannot be shown to cover the present head: it is a re-check target, not a quiet state.
  assert.deepEqual(qq.next,{actor:'PM',action:'FORM-X-1（コメント 1）の判断が現在 head に有効か不明。現在 head で再確認する'}); assert.equal(qq.gates.decisionCurrent,'UNKNOWN');
});

const g5=(o={},pr={},pairs=pair,snapExtra={})=>{const sn=snap(okPr(pr));Object.assign(sn,snapExtra);return buildQueue(sn,{overlay:o,pairings:{5:pairs[5]??pairs},...{}}).pullRequests[0];};
const withPr=(extra)=>({...ovr,prs:{'5':{...ovr.prs['5'],...extra}}});
test('review hardening: decisionGate and mainCi and duplicates',()=>{
  assert.equal(q(okPr(),{pairings:{5:pmPairing([])}}).gates.decisionCurrent,'UNKNOWN');
  assert.equal(q(okPr(),{pairings:{5:pmPairing([])}}).mergeCandidate,false);
  for (const w of ['HOLD','REVISE','REJECT']) { const r=q(okPr(),{pairings:{5:pmPairing([req(1),dec(2,w)])}}); assert.equal(r.gates.decisionCurrent,'FAIL'); assert.equal(r.mergeCandidate,false); }
  const later=pmPairing([req(1),req(3)]).requests; assert.equal(later.length,1); assert.equal(later[0].commentId,3);
  assert.equal(pmPairing([req(1),cm(2,'## PM_REQUEST — FORM-X-1: x\n本文')]).requests[0].commentId,2);
  for (const bad of [
    cm(2,'本文\n## PM_DECISION — FORM-X-1: APPROVE'), cm(2,'> ## PM_DECISION — FORM-X-1: APPROVE'),
    cm(2,'```\n## PM_DECISION — FORM-X-1: APPROVE\n```'), cm(2,'x PM_DECISION — FORM-X-1: APPROVE')])
    assert.equal(pmPairing([req(1),bad]).requests[0].decision,null);
  for (const ci of [{state:'unknown'},{state:'in_progress',conclusion:null},{state:'completed',conclusion:'failure'}]) {
    const sn=snap(okPr()); sn.main.ci=ci;
    assert.equal(buildQueue(sn,{overlay:ovr,pairings:pair}).pullRequests[0].mergeCandidate,false);
  }
});
test('re-request heading and legacy real-world shapes',()=>{
  const r=pmPairing([req(1),dec(2,'REVISE'),cm(3,'## PM_REQUEST — FORM-X-2（PM_DECISION FORM-X-1: REVISE への対応）\n本文')]).requests;
  assert.deepEqual(r.map(x=>x.id),['FORM-X-1','FORM-X-2']);
  assert.equal(r[0].decision.commentId,2); assert.equal(r[1].decision,null);
  const l=pmPairing([cm(1,'## PM_REQUEST — FORM-52-MERGE-01: 題'),cm(2,'## PM_REQUEST FORM-53-MERGE-01: 題'),
    cm(3,'## PM_DECISION — FORM-53-MERGE-01: APPROVE（条件）')]).requests;
  assert.deepEqual(l.map(x=>[x.id,x.decision?.decision??null]),[['FORM-52-MERGE-01',null],['FORM-53-MERGE-01','APPROVE']]);
  assert.equal(pmPairing([cm(1,'## PM_REQUEST — FORM-52-merge-01: 題')]).requests.length,0);
  assert.equal(pmPairing([cm(1,'\n\n## PM_REQUEST — FORM-X-1: 題')]).requests.length,1);
  assert.equal(pmPairing([{...req(1),body:'## PM_REQUEST — FORM-X-1\n```json\n{"pm_request":1,"type":"x"}\n```\n```json\n{"pm_request":1,"head":"'+sha+'"}\n```'}]).requests[0].head,null);
});
test('mergeCandidate blockers and type/pr binding',()=>{
  const ok=g5(ovr); assert.equal(ok.mergeCandidate,true);
  const other=pmPairing([cm(1,'## PM_REQUEST — FORM-X-1: t'+jb({pm_request:1,id:'FORM-X-1',head:sha,type:'budget',pr:5})),dec(2)]);
  assert.equal(g5(ovr,{},{5:other}).mergeCandidate,false);
  const otherPr=pmPairing([cm(1,'## PM_REQUEST — FORM-X-1: t'+jb({pm_request:1,id:'FORM-X-1',head:sha,type:'merge',pr:6})),dec(2)]);
  // no request names this PR's merge: unconfirmed (was FAIL when only the last request was looked at)
  assert.equal(g5(ovr,{},{5:otherPr}).gates.decisionCurrent,'UNKNOWN');
  const legacy=pmPairing([cm(1,'## PM_REQUEST — FORM-X-1: t'),dec(2)]);
  assert.equal(g5(ovr,{},{5:legacy}).gates.decisionCurrent,'UNKNOWN');
  const cases=[
    ['owner_stop',{...ovr,ownerStop:{state:'OBSERVED'}}],['owner_stop',{prs:ovr.prs}],
    ['risk_high',withPr({risk:'C'})],['risk_high',withPr({risk:'H'})],['risk_unknown',withPr({risk:'Q'})],
    ['ux_fail',withPr({uxReview:{state:'FAIL'}})],['blocked',withPr({blocked:{reason:'r',resume:'x'}})],['depends',withPr({dependsOn:['#1']})]];
  for (const [b,o] of cases) { const r=g5(o); assert.equal(r.mergeCandidate,false,b); assert.ok(r.candidateBlockers.includes(b),b); }
  const m=g5(ovr,{},pair,{mainChangedDuringRead:true}); assert.equal(m.mergeCandidate,false); assert.ok(m.candidateBlockers.includes('main_changed'));
  assert.equal(g5(withPr({risk:'M'})).mergeCandidate,true);
  assert.equal(g5(withPr({independentReview:{state:'UNKNOWN'}})).mergeCandidate,false);
});
test('null head, claimedNext, --overlay arg, __proto__, title sanitising',()=>{
  const r=q(okPr({head:null})); assert.equal(r.independentReview.state,'UNKNOWN'); assert.equal(r.mergeCandidate,false);
  const n=buildQueue(snap(okPr()),{overlay:withPr({next:{actor:'Claude',action:'a'}}),pairings:{5:pmPairing([req(1)])}}).pullRequests[0];
  assert.equal(n.next.actor,'PM'); assert.deepEqual(n.claimedNext,{actor:'Claude',action:'a'});
  const n2=buildQueue(snap(okPr()),{overlay:withPr({next:{actor:'Claude',action:'a'}}),pairings:{5:pmPairing([req(1),dec(2)])}}).pullRequests[0];
  assert.equal(n2.next.actor,'UNKNOWN'); assert.deepEqual(n2.claimedNext,{actor:'Claude',action:'a'}); // the claim never becomes the machine next
  const o=validateOverlay(JSON.parse('{"prs":{"__proto__":{"risk":"L"},"12345678":{},"5":{}}}'));
  assert.equal(Object.getPrototypeOf(o.overlay.prs),null); assert.deepEqual(Object.keys(o.overlay.prs),['5']); assert.ok(o.overlayIssues>=1);
  assert.equal(({}).risk,undefined);
  const t=prMeta({title:'a`b@c\u202ed\u2066e\u2028f\u0007g'}).title; assert.equal(t,'abcdefg');
});
test('CLI: --overlay without a path counts an issue and does not crash',async()=>{
  const {execFileSync}=await import('node:child_process');
  const out=JSON.parse(execFileSync(process.execPath,['scripts/pm-evidence.js','--queue','--overlay'],{encoding:'utf8',timeout:60000,stdio:['ignore','pipe','ignore'],env:{PATH:''}}));
  assert.equal(out.schema,'form-pm-queue/1'); assert.equal(out.overlayIssues,1);
});

// ---- Triple check (request / answer / present head), unknowns kept visible ----
const B='c'.repeat(40);
const bq=(comments,pr={},o=ovr)=>buildQueue(snap(okPr(pr)),{overlay:o,pairings:{5:pmPairing(comments)}}).pullRequests[0];
const legacyReq=id=>cm(id,'## PM_REQUEST — FORM-X-1: 題\n本文');
const legacyAns=(id,w='APPROVE')=>cm(id,'## PM_DECISION — FORM-X-1: '+w+'\n本文');
test('head A answered, then pushed to B: the answer is STALE and the next step is a re-request',()=>{
  const r=bq([req(1,'FORM-X-1',sha),dec(2,'APPROVE',sha)],{head:B});
  assert.equal(r.pm.requests[0].decision.validity,'STALE'); assert.equal(r.pm.requests[0].judgement,'STALE'); assert.equal(r.pm.requests[0].requestValidity,'STALE');
  assert.equal(r.gates.decisionCurrent,'STALE'); assert.equal(r.mergeCandidate,false);
  assert.equal(r.next.actor,'REQUESTER'); assert.match(r.next.action,/FORM-X-1/); assert.equal(r.pm.attention[0].kind,'RE_REQUEST');
  assert.ok(r.unconfirmed.includes('decisionCurrent'));
  // the same pair is CURRENT on the head it was written for
  const ok=bq([req(1),dec(2)]); assert.equal(ok.pm.requests[0].judgement,'CURRENT'); assert.deepEqual(ok.pm.attention,[]); assert.equal(ok.gates.decisionCurrent,'PASS');
  // a REVISE for an old head is not "still failing": it also needs a fresh request
  assert.equal(bq([req(1),dec(2,'REVISE')],{head:B}).gates.decisionCurrent,'STALE');
});
test('re-request with the same id: an old answer never answers the new request',()=>{
  const r=bq([req(1,'FORM-X-1',old),dec(2,'APPROVE',old,'FORM-X-1',{request_comment:1}),req(3,'FORM-X-1',sha)]);
  assert.equal(r.pm.requests.length,1); assert.equal(r.pm.requests[0].commentId,3); assert.equal(r.pm.requests[0].decision,null);
  assert.equal(r.gates.decisionCurrent,'PENDING'); assert.deepEqual(r.next,{actor:'PM',action:'FORM-X-1 に回答（コメント 3）'}); assert.equal(r.mergeCandidate,false);
  // an answer written after the new request but aimed at the old one is flagged and not applied
  const late=bq([req(1,'FORM-X-1',old),req(3,'FORM-X-1',sha),dec(4,'APPROVE',sha,'FORM-X-1',{request_comment:1})]);
  assert.equal(late.pm.requests[0].decision,null); assert.equal(late.pm.requests[0].misdirectedAnswer,true); assert.equal(late.mergeCandidate,false);
  assert.equal(bq([req(1),dec(2)]).pm.requests[0].misdirectedAnswer,false);
  // the answer that names the right request is explicit
  assert.equal(bq([req(1),dec(2,'APPROVE',sha,'FORM-X-1',{request_comment:1})]).pm.requests[0].decision.mapping,'EXPLICIT');
  assert.equal(bq([req(1),dec(2)]).pm.requests[0].decision.mapping,'BY_ORDER');
});
test('request / answer / head disagreements: only the three-way match is CURRENT',()=>{
  const cases=[ // [request head, answer head, present head, judgement, request validity]
    [sha,sha,sha,'CURRENT','CURRENT'],[old,sha,sha,'MISMATCH','STALE'],[sha,old,sha,'STALE','CURRENT'],
    [old,old,sha,'STALE','STALE'],[old,B,sha,'STALE','STALE'],[sha,sha,B,'STALE','STALE']];
  for (const [rh,dh,ph,j,rv] of cases) {
    const r=bq([req(1,'FORM-X-1',rh),dec(2,'APPROVE',dh)],{head:ph},{...ovr,prs:{'5':{...ovr.prs['5'],independentReview:{state:'PASS',evidence:'e',head:ph}}}});
    assert.equal(r.pm.requests[0].judgement,j,[rh[0],dh[0],ph[0]].join()); assert.equal(r.pm.requests[0].requestValidity,rv);
    assert.equal(r.gates.decisionCurrent,j==='CURRENT'?'PASS':'STALE'); assert.equal(r.mergeCandidate,j==='CURRENT');
  }
  // an unanswered request for an old head must be re-issued, not answered
  const open=bq([req(1,'FORM-X-1',old)]); assert.equal(open.gates.decisionCurrent,'STALE'); assert.equal(open.next.actor,'REQUESTER'); assert.equal(open.pm.attention[0].kind,'RE_REQUEST');
});
test('a malformed structured block is MALFORMED, not LEGACY and not a quiet pass',()=>{
  const badJson=cm(2,'## PM_DECISION — FORM-X-1: APPROVE\n```json\n{"pm_decision":1,\n```');
  const noHead=cm(2,'## PM_DECISION — FORM-X-1: APPROVE'+jb({pm_decision:1,id:'FORM-X-1'}));
  const wrongId=cm(2,'## PM_DECISION — FORM-X-1: APPROVE'+jb({pm_decision:1,id:'FORM-X-9',head:sha}));
  for (const bad of [badJson,noHead,wrongId]) {
    const r=bq([req(1),bad]); assert.equal(r.pm.requests[0].decision.format,'MALFORMED'); assert.equal(r.pm.requests[0].decision.head,null);
    assert.equal(r.pm.requests[0].judgement,'UNKNOWN'); assert.equal(r.gates.decisionCurrent,'UNKNOWN'); assert.equal(r.mergeCandidate,false); assert.equal(r.pm.attention[0].kind,'RECHECK');
  }
  const badReq=cm(1,'## PM_REQUEST — FORM-X-1: t\n```json\n{"pm_request":1,"type":"merge","pr":5}\n```');
  const r=bq([badReq,dec(2)]); assert.equal(r.pm.requests[0].format,'MALFORMED'); assert.equal(r.pm.requests[0].requestValidity,'UNKNOWN'); assert.equal(r.mergeCandidate,false);
  assert.equal(bq([req(1),dec(2)]).pm.requests[0].format,'STRUCTURED'); assert.equal(bq([req(1),dec(2)]).pm.requests[0].decision.format,'STRUCTURED');
});
test('legacy answers: mapping and validity are separate, and one answer counts once',()=>{
  const r=bq([legacyReq(1),legacyAns(2)]); const x=r.pm.requests[0];
  assert.equal(x.format,'LEGACY'); assert.equal(x.decision.format,'LEGACY'); assert.equal(x.decision.mapping,'BY_ORDER');
  assert.equal(x.decision.validity,'UNKNOWN'); assert.equal(x.judgement,'UNKNOWN'); assert.equal(r.gates.decisionCurrent,'UNKNOWN'); assert.equal(r.mergeCandidate,false);
  assert.equal(r.pm.attention[0].kind,'RECHECK');
  // two answers to one request are one decision (the last), never two
  const twice=bq([legacyReq(1),legacyAns(2,'HOLD'),legacyAns(3,'APPROVE')]);
  assert.equal(twice.pm.requests.length,1); assert.equal(twice.pm.requests[0].decision.commentId,3);
  // a legacy request answered by a structured decision keeps the request side unknown
  const mixed=bq([legacyReq(1),dec(2)]); assert.equal(mixed.pm.requests[0].decision.mapping,'BY_ORDER'); assert.equal(mixed.pm.requests[0].judgement,'UNKNOWN');
  assert.equal(mixed.pm.requests[0].decision.validity,'CURRENT'); // head-only view, kept separate from the three-way judgement
});
test('unreadable or cut-off comments stay UNKNOWN with the scope stated',()=>{
  const lost=buildQueue(snap(okPr()),{overlay:ovr,pairings:{5:pmPairing({state:'unknown',reason:'read_failed_or_invalid'})}}).pullRequests[0];
  assert.equal(lost.pm.state,'UNKNOWN'); assert.equal(lost.pm.reason,'comments_unavailable'); assert.deepEqual(lost.pm.scope,{commentsRead:null,pagesRead:0,perPage:100,truncated:'UNKNOWN'});
  assert.equal(lost.gates.decisionCurrent,'UNKNOWN'); assert.equal(lost.mergeCandidate,false); assert.ok(lost.unconfirmed.includes('decisionCurrent'));
  const cut=bq(Array.from({length:100},(_,i)=>req(i+1,'FORM-'+i)));
  assert.equal(cut.pm.state,'UNKNOWN'); assert.equal(cut.pm.reason,'comments_truncated'); assert.deepEqual(cut.pm.scope,{commentsRead:100,pagesRead:1,perPage:100,truncated:true});
  assert.equal(cut.mergeCandidate,false);
  const fine=bq([req(1),dec(2)]); assert.deepEqual(fine.pm.scope,{commentsRead:2,pagesRead:1,perPage:100,truncated:false});
  const none=buildQueue(snap(okPr()),{overlay:ovr}).pullRequests[0]; assert.equal(none.pm.state,'UNKNOWN'); assert.equal(none.pm.reason,'not_collected');
  // through collectSnapshot: a failed comment read is reported as unavailable, not as "no request"
  const seen={}; const read=path=>{ if (path.includes('/comments')) throw Error('x'); if (path.endsWith('/commits/main')) return {sha:old};
    if (path.includes('/pulls?')) return [{number:5}];
    if (path.includes('/pulls/5')) return {number:5,state:'open',draft:false,mergeable:true,head:{sha,ref:'a',repo:{full_name:REPO}},base:{sha:old,ref:'main'}};
    return {total_count:0,workflow_runs:[]}; };
  collectSnapshot(read,()=>null,undefined,(n,info)=>{seen[n]=pmPairing(info.comments);});
  assert.equal(seen[5].state,'UNKNOWN'); assert.equal(seen[5].reason,'comments_unavailable');
});
test('overlay missing or invalid is UNKNOWN and listed; unconfirmed required gates are enumerated',()=>{
  const none=buildQueue(snap(okPr()),{overlay:null,pairings:pair});
  assert.deepEqual(none.overlay,{state:'MISSING',issues:0}); const p=none.pullRequests[0];
  assert.equal(p.overlay,'MISSING'); assert.equal(p.risk,'UNKNOWN'); assert.equal(p.dependsOn,'UNKNOWN'); assert.equal(p.blocked,'UNKNOWN'); assert.equal(p.uxReview.state,'UNKNOWN');
  assert.deepEqual(p.overlayMissing,['risk','riskBasis','independentReview','uxReview','dependsOn','next','blocked']);
  assert.equal(none.ownerStop.state,'UNKNOWN'); assert.equal(none.otherRequests,'UNKNOWN'); assert.equal(none.pipeline,'UNKNOWN'); assert.equal(none.ownerActions,'UNKNOWN');
  assert.equal(p.mergeCandidate,false); assert.ok(p.unconfirmed.includes('independentReview'));
  assert.equal(buildQueue(snap(okPr()),{overlay:null,pairings:pair,extraOverlayIssues:1}).overlay.state,'INVALID');
  assert.equal(buildQueue(snap(okPr()),{overlay:'x',pairings:pair}).overlay.state,'INVALID');
  assert.equal(buildQueue(snap(okPr()),{overlay:{prs:{'5':{risk:'Z'}}},pairings:pair}).overlay.state,'PARTIAL');
  assert.deepEqual(buildQueue(snap(okPr()),{overlay:ovr,pairings:pair}).overlay,{state:'OBSERVED',issues:0});
  // a PR the overlay does not mention is MISSING even when the overlay itself is fine
  assert.equal(buildQueue(snap(okPr({number:6})),{overlay:ovr,pairings:{}}).pullRequests[0].overlay,'MISSING');
  const bad=buildQueue(snap(okPr({ci:{state:'unknown'},codex:{state:'unknown'},threads:{state:'unknown'},mergeable:null})),{overlay:ovr,pairings:{}}).pullRequests[0];
  assert.deepEqual(bad.unconfirmed,['ci','codex','threads','conflict','independentReview','decisionCurrent']);
  assert.deepEqual(q(okPr()).unconfirmed,['independentReview']); assert.deepEqual(q(okPr()).claimedOnly,['independentReview']);
  assert.deepEqual(q(okPr(),{overlay:null}).unconfirmed,['independentReview']);
});
test('queue keeps its CACHE_ONLY authority and stays free of raw comment text',()=>{
  const out=buildQueue(snap(okPr()),{overlay:ovr,pairings:{5:pmPairing([cm(1,'## PM_REQUEST — FORM-X-1: secret-token-1\n本文'+jb({pm_request:1,id:'FORM-X-1',head:sha,type:'merge',pr:5})),dec(2)])}});
  assert.match(out.authority,/CACHE_ONLY/); assert.ok(!JSON.stringify(out).includes('secret-token'));
});

// ---- Second round: overlay gaps block, attention over all requests, ambiguity, truncation ----
const cand=(o,pairs=pair[5])=>buildQueue(snap(okPr()),{overlay:o,pairings:{5:pairs}}).pullRequests[0];
const minus=k=>{const e={...ovr.prs['5']}; delete e[k]; return {...ovr,prs:{'5':e}};};
test('overlay gaps and bad values block the merge candidate and are reported as UNKNOWN / INVALID',()=>{
  assert.equal(cand(ovr).mergeCandidate,true);
  for (const k of ['dependsOn','blocked','uxReview']) { const r=cand(minus(k)); assert.equal(r.mergeCandidate,false,k); assert.ok(r.candidateBlockers.includes('overlay_unknown:'+k),k); assert.ok(r.overlayMissing.includes(k)); }
  for (const st of ['UNKNOWN','PENDING','FAIL']) { const r=cand(withPr({uxReview:{state:st}})); assert.equal(r.mergeCandidate,false,st); }
  assert.equal(cand(withPr({uxReview:{state:'PASS'}})).mergeCandidate,true);
  // a per-PR overlay that is not an object
  const bad=cand({...ovr,prs:{'5':'x'}}); assert.equal(bad.overlay,'INVALID'); assert.equal(bad.mergeCandidate,false); assert.ok(bad.candidateBlockers.includes('overlay_unknown:pr'));
  // bad values are never turned into "nothing"
  for (const [k,v] of [['dependsOn','x'],['dependsOn',Array(31).fill('a')],['dependsOn',[1]],['blocked','yes'],['uxReview','bad']]) {
    const r=cand(withPr({[k]:v})); assert.equal(r.mergeCandidate,false,k+JSON.stringify(v).slice(0,20)); assert.equal(r.overlay,'INVALID'); assert.ok(r.overlayInvalid.includes(k));
    if (k==='dependsOn') assert.equal(r.dependsOn,'UNKNOWN'); if (k==='blocked') assert.equal(r.blocked,'UNKNOWN');
  }
  // the top-level overlay state must be OBSERVED
  const extra=buildQueue(snap(okPr()),{overlay:ovr,pairings:pair,extraOverlayIssues:1}).pullRequests[0]; assert.equal(extra.mergeCandidate,false); assert.ok(extra.candidateBlockers.includes('overlay_unknown:overlay'));
  assert.equal(cand({...ovr,evil:1}).mergeCandidate,false);
});
test('next for a current decision: REVISE / REJECT / HOLD / unknown word, and the claim never overrides',()=>{
  const nx=w=>bq([req(1),w]).next;
  assert.equal(nx(dec(2,'REVISE')).actor,'REQUESTER'); assert.match(nx(dec(2,'REVISE')).action,/REVISE.*再依頼/);
  assert.equal(nx(dec(2,'REJECT')).actor,'REQUESTER'); assert.match(nx(dec(2,'REJECT')).action,/REJECT/);
  assert.deepEqual([nx(dec(2,'HOLD')).actor,/HOLD/.test(nx(dec(2,'HOLD')).action)],['PM',true]);
  for (const w of [dec(2,'MAYBE'),dec(2,'REVISE',sha,'FORM-X-1',{decision:'APPROVE'})]) { const r=bq([req(1),w]); assert.equal(r.next.actor,'PM'); assert.equal(r.pm.attention[0].kind,'RECHECK'); assert.equal(r.pm.attention[0].reason,'decision_word_unknown'); assert.equal(r.gates.decisionCurrent,'UNKNOWN'); }
  const lost=buildQueue(snap(okPr()),{overlay:withPr({next:{actor:'Claude',action:'a'}}),pairings:{5:pmPairing({state:'unknown'})}}).pullRequests[0];
  assert.equal(lost.next.actor,'UNKNOWN'); assert.match(lost.next.action,/comments_unavailable/); assert.deepEqual(lost.claimedNext,{actor:'Claude',action:'a'});
  const over=buildQueue(snap(okPr()),{overlay:withPr({next:{actor:'Claude',action:'a'}}),pairings:{5:pmPairing([req(1),dec(2,'REVISE')])}}).pullRequests[0];
  assert.equal(over.next.actor,'REQUESTER'); assert.deepEqual(over.claimedNext,{actor:'Claude',action:'a'});
  assert.equal(bq([req(1),dec(2)]).next.actor,'UNKNOWN'); // nothing for the machine to ask
});
test('the merge gate follows the latest merge request for this PR, not just the last request',()=>{
  const other=(id,rid)=>cm(id,'## PM_REQUEST — '+rid+': t'+jb({pm_request:1,id:rid,head:sha,type:'budget',pr:5}));
  const r=bq([req(1),dec(2),other(3,'FORM-Y-1')]);
  assert.equal(r.gates.decisionCurrent,'PASS'); assert.equal(r.mergeCandidate,true);
  assert.equal(r.pm.attention[0].id,'FORM-Y-1'); assert.equal(r.pm.attention[0].kind,'ANSWER'); // the other request still needs an answer
  const noneFor=bq([other(1,'FORM-Y-1')]); assert.equal(noneFor.gates.decisionCurrent,'UNKNOWN');
  // every request is collected, highest priority first; a replaced merge request is history
  const many=bq([req(1,'FORM-A-1',old),dec(2,'APPROVE',old,'FORM-A-1'),other(3,'FORM-Y-1'),legacyReq(4)],{head:sha});
  const kinds=many.pm.attention.map(x=>x.kind+':'+x.id);
  assert.ok(kinds.includes('RE_REQUEST:FORM-A-1')); assert.ok(kinds.includes('ANSWER:FORM-Y-1')); assert.ok(kinds.indexOf('ANSWER:FORM-Y-1')<kinds.indexOf('RE_REQUEST:FORM-A-1'));
});
test('unconfirmed lists the claimed-only review and an unknown draft state',()=>{
  const r=q(okPr()); assert.ok(r.unconfirmed.includes('independentReview')); assert.deepEqual(r.claimedOnly,['independentReview']); assert.equal(r.mergeCandidate,true);
  const d=q(okPr({draft:null})); assert.ok(d.unconfirmed.includes('notDraft')); assert.equal(d.mergeCandidate,false);
  assert.deepEqual(q(okPr(),{overlay:null}).claimedOnly,[]);
});
test('collectSnapshot: a 100-comment cut-off is its own reason, not "unavailable"',()=>{
  const full=Array.from({length:100},(_,i)=>cm(i+1,'x')); const seen={};
  const read=path=>{ if (path.includes('/comments')) return full; if (path.endsWith('/commits/main')) return {sha:old};
    if (path.includes('/pulls?')) return [{number:5}];
    if (path.includes('/pulls/5')) return {number:5,state:'open',draft:false,mergeable:true,head:{sha,ref:'a',repo:{full_name:REPO}},base:{sha:old,ref:'main'}};
    return {total_count:0,workflow_runs:[]}; };
  const snapshot=collectSnapshot(read,()=>null,undefined,(n,info)=>{seen[n]=pmPairing(info.comments);});
  assert.equal(seen[5].state,'UNKNOWN'); assert.equal(seen[5].reason,'comments_truncated'); assert.deepEqual(seen[5].scope,{commentsRead:100,pagesRead:1,perPage:100,truncated:true});
  assert.equal(snapshot.pullRequests[0].codex.state,'unknown'); // closed side is kept
  const r=buildQueue(snapshot,{overlay:ovr,pairings:seen}).pullRequests[0]; assert.equal(r.pm.reason,'comments_truncated'); assert.equal(r.mergeCandidate,false);
});
test('each request keeps the latest answer that maps to it (a stray answer does not erase it)',()=>{
  const r=bq([req(1,'FORM-X-1',sha),dec(2,'REJECT',sha,'FORM-X-1',{request_comment:1}),dec(3,'APPROVE',sha,'FORM-X-1',{request_comment:99})]);
  assert.equal(r.pm.requests[0].decision.decision,'REJECT'); assert.equal(r.pm.requests[0].decision.commentId,2); assert.equal(r.pm.requests[0].misdirectedAnswer,true);
  assert.equal(r.gates.decisionCurrent,'FAIL'); assert.equal(r.mergeCandidate,false);
});
test('an answer without request_comment is AMBIGUOUS when the id has several requests',()=>{
  const r=bq([req(1,'FORM-X-1',old),req(3,'FORM-X-1',sha),dec(4,'APPROVE',sha)]);
  assert.equal(r.pm.requests[0].decision.mapping,'AMBIGUOUS'); assert.equal(r.pm.requests[0].decision.validity,'UNKNOWN'); assert.equal(r.pm.requests[0].judgement,'UNKNOWN');
  assert.equal(r.gates.decisionCurrent,'UNKNOWN'); assert.equal(r.mergeCandidate,false); assert.equal(r.pm.attention[0].kind,'RECHECK'); assert.equal(r.pm.attention[0].reason,'mapping_ambiguous');
  // with request_comment it is explicit, and a single request stays BY_ORDER
  assert.equal(bq([req(1,'FORM-X-1',old),req(3),dec(4,'APPROVE',sha,'FORM-X-1',{request_comment:3})]).mergeCandidate,true);
  assert.equal(bq([req(1),dec(2)]).pm.requests[0].decision.mapping,'BY_ORDER');
});
test('an invalid request_comment is not treated as "absent": the answer maps to no request',()=>{
  for (const bad of ['999','1',null,1.5,-1,{}]) {
    const r=bq([req(1),dec(2,'APPROVE',sha,'FORM-X-1',{request_comment:bad})]);
    assert.equal(r.pm.requests[0].decision,null,JSON.stringify(bad)); assert.equal(r.pm.requests[0].misdirectedAnswer,true);
    assert.notEqual(r.gates.decisionCurrent,'PASS'); assert.equal(r.mergeCandidate,false);
  }
  assert.equal(bq([req(1),dec(2,'APPROVE',sha,'FORM-X-1',{request_comment:1})]).mergeCandidate,true);
});
test('wip: a PR whose branch could not be read makes the open count UNKNOWN, not a free slot',()=>{
  const two={...snap(okPr()),pullRequests:[okPr(),okPr({number:6})]};
  const w=meta=>buildQueue(two,{overlay:ovr,pairings:{},meta}).wip.openClaudePrs;
  assert.equal(w({5:{branch:'claude/a'},6:{branch:'feature/b'}}),1);
  assert.equal(w({5:{branch:'claude/a'}}),'UNKNOWN');
  assert.equal(w({}),'UNKNOWN');
  assert.equal(buildQueue({...two,pullRequests:[]},{overlay:ovr}).wip.openClaudePrs,0);
});
test('a later answer that maps to no request does not leave an earlier APPROVE standing',()=>{
  for (const [word,rc] of [['REJECT','1'],['REJECT',99],['HOLD',null],['REVISE',1.5]]) {
    const r=bq([req(1,'FORM-X-1',sha),dec(2,'APPROVE',sha),dec(3,word,sha,'FORM-X-1',{request_comment:rc})]); const tag=word+JSON.stringify(rc);
    assert.equal(r.pm.requests[0].misdirectedAfter,true,tag); assert.equal(r.gates.decisionCurrent,'UNKNOWN',tag); assert.equal(r.mergeCandidate,false,tag);
    assert.ok(r.pm.attention.some(a=>a.kind==='RECHECK'&&a.reason==='misdirected_answer_after_decision'),tag);
  }
  // a stray answer BEFORE the standing approval changes nothing
  const ok=bq([req(1,'FORM-X-1',sha),dec(2,'REJECT',sha,'FORM-X-1',{request_comment:99}),dec(3,'APPROVE',sha)]);
  assert.equal(ok.pm.requests[0].misdirectedAfter,false); assert.equal(ok.gates.decisionCurrent,'PASS');
});
test('the decision word must end at a delimiter',()=>{
  const body='## PM_DECISION — FORM-X-1: APPROVEしない'+jb({pm_decision:1,id:'FORM-X-1',head:sha});
  const r=bq([req(1,'FORM-X-1',sha),cm(2,body)]);
  assert.notEqual(r.gates.decisionCurrent,'PASS'); assert.equal(r.mergeCandidate,false);
});
test('a decision heading whose word cannot be read is kept as UNKNOWN and never leaves an earlier APPROVE standing',()=>{
  for (const w of ['REJECT.','REJECTします','HOLD中','REVISE要','REJECT!','**REJECT**','却下','']) {
    const r=bq([req(1,'FORM-X-1',sha),dec(2,'APPROVE',sha),cm(3,'## PM_DECISION — FORM-X-1: '+w+jb({pm_decision:1,id:'FORM-X-1',head:sha}))]);
    assert.equal(r.pm.requests[0].decision.commentId,3,w); assert.equal(r.pm.requests[0].decision.decision,'UNKNOWN',w);
    assert.equal(r.gates.decisionCurrent,'UNKNOWN',w); assert.equal(r.mergeCandidate,false,w); assert.ok(r.pm.attention.some(a=>a.kind==='RECHECK'),w);
  }
  for (const w of ['APPROVE','APPROVE（条件つき）','APPROVE (cond)','APPROVE、理由','APPROVE。'])
    assert.equal(bq([req(1,'FORM-X-1',sha),cm(2,'## PM_DECISION — FORM-X-1: '+w+jb({pm_decision:1,id:'FORM-X-1',head:sha}))]).gates.decisionCurrent,'PASS',w);
});
test('an answer under another id that points at this request does not leave its APPROVE standing',()=>{
  const r=bq([req(1,'FORM-X-1',sha),dec(2,'APPROVE',sha),dec(3,'REJECT',sha,'FORM-X-2',{request_comment:1})]);
  assert.equal(r.pm.requests[0].misdirectedAfter,true); assert.equal(r.gates.decisionCurrent,'UNKNOWN'); assert.equal(r.mergeCandidate,false);
});
test('an answer under another id only counts when it comes after the adopted answer',()=>{
  const r=bq([req(1,'FORM-X-1',sha),dec(2,'REJECT',sha,'FORM-X-2',{request_comment:1}),dec(3,'APPROVE',sha,'FORM-X-1',{request_comment:1})]);
  assert.equal(r.pm.requests[0].misdirectedAfter,false); assert.equal(r.gates.decisionCurrent,'PASS');
});
test('a current REVISE / REJECT / HOLD on a non-merge request stays in attention',()=>{
  for (const w of ['REVISE','REJECT','HOLD']) {
    const r=bq([cm(1,'## PM_REQUEST — FORM-B-1: t'+jb({pm_request:1,id:'FORM-B-1',head:sha,type:'budget',pr:5})),dec(2,w,sha,'FORM-B-1')]);
    assert.deepEqual(r.pm.attention.map(a=>[a.kind,a.id]),[[w,'FORM-B-1']],w); assert.notEqual(r.next.actor,'UNKNOWN',w);
  }
});

// ---- Real PM comments (fixtures copied verbatim from #69/#73) as regression cases ----
const fx=n=>readFileSync(new URL('./fixtures/pm-evidence/'+n,import.meta.url),'utf8');
const owner=(id,body)=>({id,author_association:'OWNER',created_at:'2026-12-16T00:00:00Z',body});
const H69='f687127a58b3e3a36708050a851cfeb3208338e8', H73='295a08cd1c63a89f6bbd849bfee2a2b5e02d11fe';
const real=()=>[
  owner(7767872602,fx('hold-7767872602.md')),
  owner(7771852637,fx('request-7771852637.md')),
  owner(7775109964,fx('decision-7775109964.md'))
];
test('real #69 request ("HOLD の是正後" in the heading) is a REQUEST, not a decision; it pairs with its APPROVE',()=>{
  const p=pmPairing(real());
  assert.equal(p.state,'OBSERVED');
  // the old HOLD (for -03) has no request in this page: it is not turned into anything
  assert.deepEqual(p.requests.map(q=>q.id),['FORM-69-MERGE-04']);
  const q=p.requests[0];
  assert.equal(q.commentId,7771852637);
  assert.equal(q.type,'merge'); // written as "MERGE" in the comment
  assert.equal(q.pr,69);
  assert.equal(q.head,H69);
  assert.equal(q.supersedes,'FORM-69-MERGE-03');
  assert.equal(q.decision.decision,'APPROVE');
  assert.equal(q.decision.requestComment,7771852637);
  assert.equal(q.decision.mapping,'EXPLICIT');
  assert.equal(q.decision.head,H69);
  assert.equal(q.decision.conditions.length,2);
});
test('the real APPROVE is current only at the latest head; a newer head makes it stale and needs a re-request',()=>{
  const snap=(head)=>({finishedAt:'t',main:{sha:'c'.repeat(40),ci:{state:'completed',conclusion:'success'}},mainChangedDuringRead:false,
    pullRequests:[{number:69,head,base:'d'.repeat(40),draft:false,mergeable:true}]});
  const gate=head=>buildQueue(snap(head),{pairings:{69:pmPairing(real())}}).pullRequests[0];
  const cur=gate(H69);
  assert.equal(cur.gates.decisionCurrent,'PASS');
  assert.equal(cur.pm.requests[0].judgement,'CURRENT');
  assert.equal(cur.pm.attention.length,0);
  const stale=gate(sha);
  assert.equal(stale.gates.decisionCurrent,'STALE');
  assert.equal(stale.pm.attention[0].kind,'RE_REQUEST');
});
test('before the answer exists, the real request is a pending merge request, not an answer',()=>{
  const p=pmPairing(real().slice(0,2));
  assert.equal(p.requests[0].decision,null);
  assert.equal(p.requests[0].type,'merge');
});
test('a request that names an older id replaces it (same PR); the older one is history',()=>{
  const older=owner(7756348437,'## PM_REQUEST — FORM-69-MERGE-03: 保存 UI\n\n```json\n{"pm_request":1,"id":"FORM-69-MERGE-03","type":"merge","pr":69,"head":"'+'1'.repeat(40)+'"}\n```');
  const p=pmPairing([older,...real()]);
  const [a,b]=p.requests;
  assert.equal(a.id,'FORM-69-MERGE-03');
  assert.deepEqual(a.supersededBy,{id:'FORM-69-MERGE-04',commentId:7771852637});
  assert.equal(a.decision.decision,'HOLD'); // the real HOLD answers the older request
  assert.equal(a.decision.requestComment,7756348437);
  assert.equal(b.supersededBy,null);
  const q=buildQueue({finishedAt:'t',main:{sha:'c'.repeat(40)},mainChangedDuringRead:false,pullRequests:[{number:69,head:H69,draft:false}]},{pairings:{69:p}}).pullRequests[0];
  assert.equal(q.gates.decisionCurrent,'PASS'); // the latest merge request decides; the old HOLD does not block it
  assert.equal(q.pm.attention.length,0);
});
test('a supersedes naming another PR or an earlier-than-self id never hides a request',()=>{
  const a=owner(10,'## PM_REQUEST — FORM-1-X: a\n```json\n{"pm_request":1,"id":"FORM-1-X","type":"merge","pr":1,"head":"'+sha+'"}\n```');
  const b=owner(11,'## PM_REQUEST — FORM-2-X: b\n```json\n{"pm_request":1,"id":"FORM-2-X","type":"merge","pr":2,"head":"'+sha+'","supersedes":"FORM-1-X"}\n```');
  const c=owner(5,'## PM_REQUEST — FORM-3-X: c\n```json\n{"pm_request":1,"id":"FORM-3-X","type":"design","head":"'+sha+'","supersedes":"FORM-1-X"}\n```');
  const r=pmPairing([a,b,c]).requests;
  assert.deepEqual(r.map(x=>x.supersededBy),[null,null,null]);
});
test('real conditional APPROVE: conditions are kept as written; its request is needed to pair it',()=>{
  const req=owner(7770371942,'## PM_REQUEST — FORM-73-MERGE-01: 取り込み\n```json\n{"pm_request":1,"id":"FORM-73-MERGE-01","type":"merge","pr":73,"head":"'+H73+'"}\n```');
  const dec=owner(7775142526,fx('decision-conditional-7775142526.md'));
  const q=pmPairing([req,dec]).requests[0];
  assert.equal(q.decision.decision,'APPROVE');
  assert.equal(q.decision.requestComment,7770371942);
  assert.equal(q.decision.head,H73);
  assert.equal(q.decision.conditions.length,2);
  assert.match(q.decision.conditions[0],/CI run 49826809783/);
  // without its request the answer is not turned into a request or an approval
  assert.deepEqual(pmPairing([dec]).requests,[]);
  // a malformed conditions value is INVALID, never dropped silently
  const bad=owner(7775142526,fx('decision-conditional-7775142526.md').replace(/"conditions":\[/,'"conditions":[1,'));
  assert.equal(pmPairing([req,bad]).requests[0].decision.conditions,'INVALID');
});
test('design and ci requests (no PR) are kept apart from merge requests and never feed a merge gate',()=>{
  const d=owner(20,'## PM_REQUEST — FORM-D-01: 設計\n```json\n{"pm_request":1,"id":"FORM-D-01","type":"design","head":"'+sha+'"}\n```');
  const c=owner(21,'## PM_REQUEST — FORM-C-01: CI\n```json\n{"pm_request":1,"id":"FORM-C-01","type":"CI","head":"'+sha+'"}\n```');
  const r=pmPairing([d,c]).requests;
  assert.deepEqual(r.map(x=>[x.type,x.pr]),[['design',null],['ci',null]]);
  const q=buildQueue({finishedAt:'t',main:{sha:'c'.repeat(40)},mainChangedDuringRead:false,pullRequests:[{number:5,head:sha,draft:false}]},{pairings:{5:pmPairing([d,c])}}).pullRequests[0];
  assert.equal(q.gates.decisionCurrent,'UNKNOWN');
  assert.equal(q.mergeCandidate,false);
});
test('decision words in a request heading or body never make it a decision',()=>{
  const p=pmPairing([owner(30,'## PM_REQUEST — FORM-X-01: APPROVE と HOLD の是正後\n\nPM_DECISION — FORM-X-01: APPROVE\n```json\n{"pm_request":1,"id":"FORM-X-01","type":"merge","pr":1,"head":"'+sha+'"}\n```')]);
  assert.equal(p.requests.length,1);
  assert.equal(p.requests[0].decision,null);
});

// ---- review follow-ups: supersedes is same-type only; answers to replaced requests are not silently dropped ----
const rq=(id,fid,type,pr,extra='',head=sha)=>owner(id,'## PM_REQUEST — '+fid+': x\n```json\n{"pm_request":1,"id":"'+fid+'"'+(type?',"type":"'+type+'"':'')+(pr?',"pr":'+pr:'')+',"head":"'+head+'"'+extra+'}\n```');
const dc=(id,fid,word,reqc,head=sha,extra='')=>owner(id,'## PM_DECISION — '+fid+': '+word+'\n```json\n{"pm_decision":1,"id":"'+fid+'","request_comment":'+reqc+',"head":"'+head+'","decision":"'+word+'"'+extra+'}\n```');
const qOf=(pairing,n)=>buildQueue({finishedAt:'t',main:{sha:'c'.repeat(40)},mainChangedDuringRead:false,pullRequests:[{number:n,head:sha,draft:false}]},{pairings:{[n]:pairing}}).pullRequests[0];
test('P2: a design request (or a misspelled type) cannot replace a merge request; its HOLD stays visible',()=>{
  for (const other of ['design','merge-req',null]) {
    const cs=[rq(1,'FORM-9-M','merge',9),dc(2,'FORM-9-M','HOLD',1),rq(3,'FORM-9-D',other,9,',"supersedes":"FORM-9-M"'),dc(4,'FORM-9-D','APPROVE',3)];
    const p=pmPairing(cs);
    assert.equal(p.requests[0].supersededBy,null,String(other));
    const q=qOf(p,9);
    assert.equal(q.gates.decisionCurrent,'FAIL');
    assert.deepEqual(q.pm.attention.map(a=>[a.kind,a.id]).filter(a=>a[1]==='FORM-9-M'),[['HOLD','FORM-9-M']]);
    assert.notEqual(q.next.actor,'UNKNOWN');
  }
});
test('P2: the latest merge request stays in attention even if flagged superseded',()=>{
  const q=qOf({state:'OBSERVED',scope:{},requests:[{id:'FORM-9-M',commentId:1,type:'merge',pr:9,head:sha,supersededBy:{id:'X',commentId:5},
    decision:{commentId:2,decision:'HOLD',head:sha,requestComment:1,mapping:'EXPLICIT'}}]},9);
  assert.equal(q.pm.attention[0].kind,'HOLD');
});
test('requests with no readable type never replace each other (both null)',()=>{
  const p=pmPairing([rq(1,'FORM-9-M',null,9),dc(2,'FORM-9-M','HOLD',1),rq(3,'FORM-9-N',null,9,',"supersedes":"FORM-9-M"')]);
  assert.deepEqual(p.requests.map(x=>x.supersededBy),[null,null]);
});
test('a request that names a NEWER request (same PR, same type) does not replace it',()=>{
  const r=pmPairing([rq(10,'FORM-9-A','merge',9,',"supersedes":"FORM-9-B"'),rq(11,'FORM-9-B','merge',9)]).requests;
  assert.deepEqual(r.map(x=>x.supersededBy),[null,null]);
});
test('supersededBy hides a replaced non-merge request from attention (history), same type only',()=>{
  const p=pmPairing([rq(10,'FORM-D-1','design',null),rq(11,'FORM-D-2','design',null,',"supersedes":"FORM-D-1"')]);
  assert.deepEqual(p.requests[0].supersededBy,{id:'FORM-D-2',commentId:11});
  const a=qOf(p,5).pm.attention;
  assert.deepEqual(a.map(x=>x.id),['FORM-D-2']);
  // a ci request cannot replace a design request
  assert.equal(pmPairing([rq(10,'FORM-D-1','design',null),rq(11,'FORM-C-1','ci',null,',"supersedes":"FORM-D-1"')]).requests[0].supersededBy,null);
});
test('P3: an answer written after the replacement, aimed at the replaced request, is flagged for recheck',()=>{
  const cs=[rq(1,'FORM-9-OLD','merge',9),rq(2,'FORM-9-NEW','merge',9,',"supersedes":"FORM-9-OLD"'),dc(3,'FORM-9-OLD','HOLD',1)];
  const a=qOf(pmPairing(cs),9).pm.attention.filter(x=>x.id==='FORM-9-OLD');
  assert.deepEqual(a.map(x=>[x.kind,x.reason]),[['RECHECK','answer_to_superseded_request']]);
  assert.ok(JSON.stringify(qOf(pmPairing([rq(1,'FORM-9-OLD','merge',9),rq(2,'FORM-9-NEW','merge',9,',"supersedes":"FORM-9-OLD"'),dc(3,'FORM-9-OLD','HOLD',1),dc(4,'FORM-9-NEW','APPROVE',2)]),9)).includes('置き換え済みの依頼'));
  // an answer written BEFORE the replacement is history
  const h=[rq(1,'FORM-9-OLD','merge',9),dc(2,'FORM-9-OLD','HOLD',1),rq(3,'FORM-9-NEW','merge',9,',"supersedes":"FORM-9-OLD"')];
  assert.deepEqual(qOf(pmPairing(h),9).pm.attention.filter(x=>x.id==='FORM-9-OLD'),[]);
});
test('conditions limits: 20 items / 2000 chars pass, 21 items / 2001 chars are INVALID',()=>{
  const cond=c=>pmPairing([rq(1,'FORM-9-M','merge',9),dc(2,'FORM-9-M','APPROVE',1,sha,',"conditions":'+JSON.stringify(c))]).requests[0].decision.conditions;
  assert.equal(cond(Array(20).fill('a')).length,20);
  assert.equal(cond(Array(21).fill('a')),'INVALID');
  assert.equal(cond(['a'.repeat(2000)])[0].length,2000);
  assert.equal(cond(['a'.repeat(2001)]),'INVALID');
});
