import test from 'node:test';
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
const req=(id,rid='FORM-X-1',head=sha)=>cm(id,'## PM_REQUEST — '+rid+': t'+jb({pm_request:1,id:rid,head}));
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
  assert.deepEqual(r.overlay.prs['49'].dependsOn,[]);
  assert.equal(validateOverlay(null).overlayIssues,0);
  assert.equal(validateOverlay([1]).overlayIssues,1);
  assert.equal(validateOverlay({prs:{'1':{independentReview:{state:'MAYBE'}}}}).overlay.prs['1'].independentReview.state,'UNKNOWN');
});
const okPr=(over={})=>({number:5,head:sha,base:old,draft:false,mergeable:true,ci:{state:'completed',conclusion:'success',runId:7},
  codex:{state:'completed',unresolved:false,commentId:8},threads:{state:'observed',unresolved:0},independentReview:'PM_REQUIRED',...over});
const snap=(pr)=>({schema:1,finishedAt:'t',main:{sha:old,ci:{state:'completed',conclusion:'success',runId:3}},pullRequests:[pr],mainChangedDuringRead:false});
const ovr={prs:{'5':{independentReview:{state:'PASS',evidence:'e',head:sha}}}};
const pair={5:pmPairing([req(1),dec(2)])};
const q=(pr,o={})=>buildQueue(snap(pr),{overlay:ovr,pairings:pair,...o}).pullRequests[0];
test('buildQueue: mergeCandidate only when every gate passes',()=>{
  const g=q(okPr()); assert.equal(g.mergeCandidate,true); assert.ok(Object.values(g.gates).every(x=>x==='PASS'));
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
  assert.deepEqual(q(okPr(),{overlay:null,pairings:{}}).next,{actor:'UNKNOWN',action:null});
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
  assert.deepEqual(qq.next,{actor:'UNKNOWN',action:null}); assert.equal(qq.gates.decisionCurrent,'UNKNOWN');
});
