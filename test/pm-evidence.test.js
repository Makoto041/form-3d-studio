import test from 'node:test';
import assert from 'node:assert/strict';
import {ciEvidence,codexEvidence,threadEvidence,collectSnapshot,REPO} from '../scripts/pm-evidence.js';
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
