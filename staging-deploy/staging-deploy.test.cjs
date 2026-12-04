'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {verifyCodex, verifyChecks, nextTag, StagingGit, hasCodexQuotaEvidence} = require('./auto-staging-deploy.cjs');
const {StagingPR} = require('./staging-pr.cjs');

const SHA = 'a'.repeat(40);
const bot = { user: {login:'chatgpt-codex-connector[bot]'} };
test('same-head clean Codex receipt is accepted', () => {
  assert.doesNotThrow(() => verifyCodex({
    head:SHA, requestId:1, comments:[
      {id:1,body:'@codex review',created_at:'2026-11-01T00:00:00Z'},
      {...bot,body:"Codex Review: Didn't find any major issues.\nReviewed commit: " + SHA.slice(0,10),
        created_at:'2026-11-01T00:01:00Z'}], reviews:[],reactions:[]
  }));
});
test('old-head Codex review is rejected', () => {
  assert.throws(() => verifyCodex({
    head:SHA, comments:[{...bot,body:"Codex Review: Didn't find any major issues.\nReviewed commit: " + 'b'.repeat(10),
      created_at:'2026-11-01T00:01:00Z'}],reviews:[],reactions:[]
  }),/has not cleared/);
});
test('staging-presence check is exempt but other missing checks block', () => {
  assert.doesNotThrow(() => verifyChecks({head:SHA,number:1,
    protection:{requiresStatusChecks:true,requiredStatusChecks:[{context:'check-commits'}]},
    rules:[{type:'workflows',parameters:{workflows:[{path:'.github/workflows/check-commits-in-staging.yml'}]}}],checks:[],statuses:[],runs:[]}));
  assert.throws(() => verifyChecks({head:SHA,number:1,
    protection:{requiresStatusChecks:true,requiredStatusChecks:[{context:'check-commits'},{context:'java-tests'}]},
    rules:[{type:'workflows',parameters:{workflows:[{path:'.github/workflows/check-commits-in-staging.yml'}]}}],checks:[],statuses:[],runs:[]}),/java-tests: missing/);
});
test('versioning retains numeric patch ordering', () => {
  assert.equal(nextTag(['dev-v1.1.9','dev-v1.1.10','dev-v1.2.0']), 'dev-v1.2.1');
});
test('staging PR implementation replaces direct promotion', () => {
  assert.ok(StagingPR.prototype instanceof StagingGit);
  const s = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.match(s,/this\.run\('gh'/);
  assert.match(s,/--match-head-commit/);
  assert.match(s,/--merge/);
  assert.doesNotMatch(s,/mergeable_state === 'clean'/);
  assert.match(s,/commit-tree/);
  assert.doesNotMatch(s,/refs\/heads\/staging'\]/);
});
test('structured single-comment reporting and quota fallback are present', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(source,/central-staging-deploy:v1/);
  assert.match(source,/PATCH \/repos\/\{owner\}\/\{repo\}\/issues\/comments\/\{comment_id\}/);
  assert.match(source,/Codex quota exhausted/);
  assert.match(source,/STAGING_RUN_URL/);
});

test('expected staging-presence failure is exempt during pre-promotion', () => {
  const run = {id:4,event:'pull_request',head_sha:SHA,pull_requests:[{number:1}],
    path:'.github/workflows/check-commits-in-staging.yml@main',check_suite_id:42};
  const stagingCheck = {name:'check-commits-in-staging',app:{id:15368},check_suite:{id:42},
    status:'completed',conclusion:'failure'};
  const otherFail = {name:'java-tests',app:{id:15368},check_suite:{id:43},
    status:'completed',conclusion:'failure'};
  const base = {head:SHA,number:1,protection:{requiresStatusChecks:true,requiredStatusChecks:[
    {context:'check-commits-in-staging'},{context:'java-tests'}]}, rules:[],statuses:[],runs:[run]};
  assert.throws(() => verifyChecks({...base,checks:[stagingCheck,otherFail]}),/java-tests: failure/);
  assert.doesNotThrow(() => verifyChecks({...base,checks:[stagingCheck],
    protection:{requiresStatusChecks:true,requiredStatusChecks:[{context:'check-commits-in-staging'}]}}));
  assert.doesNotThrow(() => verifyChecks({...base,checks:[{...stagingCheck,check_suite:{id:99}}],
    protection:{requiresStatusChecks:true,requiredStatusChecks:[{context:'check-commits-in-staging'}]}}));
});
test('temporary staging promotion uses app merge and verifies resulting merge before tagging', () => {
  const s = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.match(s,/--match-head-commit/);
  assert.match(s,/this\.run\('gh'/);
  assert.match(s,/--merge/);
  assert.match(s,/expectedStagingBase/);
  assert.match(s,/finalPR\.merged/);
  assert.match(s,/mergedMeta\.startsWith/);
  assert.match(s,/await this\.assertStaging\(this\.staging\)/);
});
test('quota fallback has a head-bound structured proof, not prose substring matching', () => {
  const s = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(s,/codex-review-unavailable:v1/);
  assert.match(s,/receipt\.status === 'rate_limited' && receipt\.commit_sha === head/);
  assert.doesNotMatch(s,/some\(c => \/\(\?:rate limit\|usage limit/);
});
test('fork pull requests are blocked before staging promotion', () => {
  const s = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(s,/pr\.head\.repo\?\.id !== pr\.base\.repo\?\.id/);
});

test('current-head completed clean Codex review summary clears without explicit request', () => {
  const state = {code_review: {commit_sha: SHA, status: 'completed', has_any_findings: false,
    has_unresolved_findings: false}};
  const summary = {id:2, ...bot, created_at:'2026-11-18T09:01:48Z',
    body:'<!-- codex-review-state:v1 ' + JSON.stringify(state) + ' -->'};
  assert.doesNotThrow(() => verifyCodex({head:SHA,comments:[summary],reviews:[],reactions:[]}));
});
test('Codex summary fails closed for stale SHA, findings and pending status', () => {
  const cases = [
    {commit_sha:'b'.repeat(40),status:'completed',has_any_findings:false,has_unresolved_findings:false},
    {commit_sha:SHA,status:'completed',has_any_findings:true,has_unresolved_findings:true},
    {commit_sha:SHA,status:'pending',has_any_findings:false,has_unresolved_findings:false},
  ];
  for (const code_review of cases) {
    const comment = {id:2,...bot,created_at:'2026-11-18T09:01:48Z',
      body:'<!-- codex-review-state:v1 ' + JSON.stringify({code_review}) + ' -->'};
    assert.throws(() => verifyCodex({head:SHA,comments:[comment],reviews:[],reactions:[]}),/has not cleared/);
  }
});
test('newer Codex review request invalidates an earlier clean summary', () => {
  const code_review = {commit_sha:SHA,status:'completed',has_any_findings:false,has_unresolved_findings:false};
  const comments = [{id:2,...bot,created_at:'2026-11-18T09:01:48Z',
    body:'<!-- codex-review-state:v1 ' + JSON.stringify({code_review}) + ' -->'},
    {id:3,body:'@codex review',created_at:'2026-11-18T10:00:00Z'}];
  assert.throws(() => verifyCodex({head:SHA,comments,reviews:[],reactions:[],requestId:3}),/has not cleared/);
});

test('PR #600: failed check-commits is expected and does not block pre-promotion', () => {
  const stagingCheck = {name:'check-commits',status:'completed',conclusion:'failure',
    app:{id:15368},check_suite:{id:99}};
  const base = {head:SHA,number:600,protection:{requiresStatusChecks:true,
    requiredStatusChecks:[{context:'check-commits'}]},
    rules:[],checks:[stagingCheck],statuses:[],runs:[]};
  assert.doesNotThrow(() => verifyChecks(base));
  assert.throws(() => verifyChecks({...base,
    protection:{requiresStatusChecks:true,requiredStatusChecks:[
      {context:'check-commits'},{context:'java-tests'}]}}),/java-tests: missing/);
  assert.throws(() => verifyChecks({...base,
    protection:{requiresStatusChecks:true,requiredStatusChecks:[{context:'check-commits-extra'}]},
    checks:[{...stagingCheck,name:'check-commits-extra'}]}),/check-commits-extra: failure/);
});
test('deployment status does not repeat PR number and marks failed stages accurately', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(source,/## 🚀 Staging deployment/);
  assert.doesNotMatch(source,/Staging deployment · PR #|Main PR:/);
  assert.ok(source.includes("if (failed && failedStep === key) return '❌ Failed'"));
  assert.ok(source.includes("failed ? '⏭️ Not started'"));
});

test('auto staging merge uses approved App token and refuses missing credentials', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  const staging = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.match(source,/env\.GH_TOKEN = env\.STAGING_DEPLOY_APP_TOKEN/);
  assert.match(source,/Organization App token is missing/);
  assert.match(staging,/--match-head-commit/);
  assert.doesNotMatch(staging,/promotionReadiness|readiness\.pending/);
  assert.match(staging,/current\.base\.sha !== expectedStagingBase/);
  assert.doesNotMatch(staging,/refs\/heads\/staging'\]/);
});

test('temporary staging promotion never waits on its own CI checks', () => {
  const source = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.doesNotMatch(source,/promotionReadiness|getBranchRules|getBranchProtection|listForRef|getCombinedStatusForRef|listWorkflowRunsForRepo/);
  assert.match(source,/No staging promotion PR CI checks or manual approval are required/);
  assert.match(source,/await assertCurrent\(\)/);
  assert.match(source,/current\.head\.sha !== commit/);
  assert.match(source,/current\.base\.sha !== expectedStagingBase/);
  assert.match(source,/--match-head-commit/);
  assert.match(source,/this\.run\('gh'/);
});
test('staging App REST merge verifies exact base tree and handles API errors', () => {
  const source = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.match(source,/--match-head-commit/);
  assert.match(source,/expectedStagingBase/);
  assert.match(source,/mergedMeta\.startsWith/);
  assert.match(source,/Automatic staging PR merge failed/);
  assert.doesNotMatch(source,/lastMergeError/);
});

test('each deploy-staging invocation acknowledges and edits only its own status comment', () => {
  const workflow = fs.readFileSync(path.join(__dirname,'../.github/workflows/reusable-staging-deploy.yml'),'utf8');
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(workflow,/  acknowledge:/);
  assert.match(workflow,/    needs: acknowledge/);
  assert.match(workflow,/github\.rest\.issues\.createComment/);
  assert.match(workflow,/STAGING_ACK_COMMENT_ID: \$\{\{ needs\.acknowledge\.outputs\.comment_id \}\}/);
  assert.match(workflow,/github\.rest\.issues\.updateComment/);
  assert.match(source,/Number\(process\.env\.STAGING_ACK_COMMENT_ID\)/);
  assert.match(source,/PATCH \/repos\/\{owner\}\/\{repo\}\/issues\/comments\/\{comment_id\}/);
  assert.doesNotMatch(source,/const mine = \[\.\.\.existing\]\.reverse\(\)/);
});

test('staging status links tag to CI/CD run, not Git tree', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(source,/STAGING_RUN_URL \? \x60\[\$\{process\.env\.STAGING_TAG\} — View deployment\]/);
  assert.doesNotMatch(source,/\/tree\/\$\{process\.env\.STAGING_TAG\}/);
  assert.match(source,/process\.env\.STAGING_RUN_URL = deployment\.html_url/);
});
test('staging status distinguishes a replay from a new promotion', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(source,/const previouslyTagged = Boolean\(published\)/);
  assert.match(source,/Existing staging promotion verified \(no new PR or merge\)/);
  assert.match(source,/no new tag or deployment/);
  assert.match(source,/Staging PR auto-merged by authorized GitHub App/);
});

test('exact authenticated Codex quota response plus failed current-head summary enables human fallback', () => {
  const head = SHA;
  const summary = {id:2,...bot,created_at:'2026-11-19T12:04:28Z',
    body:'<!-- codex-review-state:v1 ' + JSON.stringify({code_review:{
      commit_sha:head,status:'failed',has_any_findings:true,has_unresolved_findings:true
    }}) + ' -->'};
  const quota = {id:3,...bot,created_at:'2026-11-19T12:04:30Z',
    body:'You have reached your Codex usage limits for code reviews. You can see your limits in the [Codex usage dashboard](https://chatgpt.com/codex/cloud/settings/usage).'};
  const base = {comments:[summary,quota],head,prCreatedAt:Date.parse('2026-11-19T12:03:00Z')};
  assert.equal(hasCodexQuotaEvidence(base),true);
  assert.equal(hasCodexQuotaEvidence({...base,head:'b'.repeat(40)}),false);
  assert.equal(hasCodexQuotaEvidence({...base,latestRequestAt:Date.parse('2026-11-19T12:05:00Z')}),false);
  assert.equal(hasCodexQuotaEvidence({...base,comments:[quota]}),false);
  assert.equal(hasCodexQuotaEvidence({...base,comments:[{...quota,user:{login:'someone-else'}} ,summary]}),false);
  assert.equal(hasCodexQuotaEvidence({...base,comments:[{...summary,body:summary.body.replace('failed','completed')},quota]}),false);
});
test('structured current-head Codex rate-limit receipt remains supported', () => {
  const evidence = {id:4,...bot,created_at:'2026-11-19T12:04:30Z',
    body:'<!-- codex-review-unavailable:v1 ' + JSON.stringify({status:'rate_limited',commit_sha:SHA}) + ' -->'};
  assert.equal(hasCodexQuotaEvidence({comments:[evidence],head:SHA}),true);
  assert.equal(hasCodexQuotaEvidence({comments:[evidence],head:'b'.repeat(40)}),false);
});


test('temporary staging PR waits for mergeability calculation, not its checks', () => {
  const source = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.match(source,/current\.mergeable === true/);
  assert.match(source,/current\.mergeable === false/);
  assert.match(source,/current\.mergeable !== true/);
  assert.match(source,/attempt < 10/);
  assert.match(source,/await assertCurrent\(\)/);
  assert.match(source,/beforeMerge\.head\.sha !== commit/);
  assert.match(source,/beforeMerge\.base\.sha !== expectedStagingBase/);
  assert.doesNotMatch(source,/promotionReadiness|listForRef|getCombinedStatusForRef/);
});

test('staging merge uses authenticated gh on an isolated self-hosted runner', () => {
  const source = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  const workflow = fs.readFileSync(path.join(__dirname,'../.github/workflows/reusable-staging-deploy.yml'),'utf8');
  assert.ok(source.includes("this.run('gh'"));
  assert.ok(source.includes("'--merge'"));
  assert.ok(source.includes("'--admin'"));
  assert.ok(source.includes("'--match-head-commit'"));
  assert.ok(source.includes('appAuth: true'));
  assert.ok(!source.includes('this.app.rest.pulls.merge'));
  assert.ok(workflow.includes('runs-on: self-hosted'));
  assert.ok(workflow.includes('Install pinned GitHub CLI for App-admin merge'));
  assert.ok(workflow.includes('staging-deploy/install-gh.sh'));
  assert.ok(fs.readFileSync(path.join(__dirname,'install-gh.sh'),'utf8').includes('sha256sum --check --status'));
  assert.ok(workflow.includes('command -v gh'));
  assert.ok(workflow.includes('gh --version'));
});

test('temporary staging PR tag publication never re-pushes protected staging', () => {
  const source = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.ok(!source.includes("'--atomic','origin'"));
  assert.ok(!source.includes("this.staging + ':refs/heads/staging'"));
  // Multiple target publication paths may add guards and tag pushes; ensure
  // every published tag path stays protected without relying on a fixed count.
  assert.ok((source.match(/await this\.assertStaging\(this\.staging\)/g)||[]).length >= 3);
  assert.ok((source.match(/this\.git\('push','origin','refs\/tags\/'/g)||[]).length >= 2);
});
test('PR-controlled workflow code never executes on a persistent checks runner', () => {
  const tests = fs.readFileSync(path.join(__dirname,'../.github/workflows/test-central-staging.yml'),'utf8');
  assert.ok(!tests.includes('runner-toolchain:'));
  assert.ok(tests.includes('runs-on: ubuntu-latest'));
  const deploy = fs.readFileSync(path.join(__dirname,'../.github/workflows/reusable-staging-deploy.yml'),'utf8');
  assert.ok(deploy.includes('runs-on: self-hosted'));
  assert.ok(deploy.includes('group: checks-runners')); // acknowledgment only
});

for (const workflowFile of ['cicd.yml', 'ci-cd.yml', 'cicd.yaml', 'ci-cd.yaml']) {
test(`integration: promote and publish tag using ${workflowFile}`, async () => {
  const base='1'.repeat(40), head='2'.repeat(40), tree='3'.repeat(40);
  const promotion='4'.repeat(40), mergedSha='5'.repeat(40);
  const events=[];
  let merged=false;
  const app={rest:{
    git:{getRef:async()=>{const e=new Error('not found');e.status=404;throw e;}},
    pulls:{
      list:async()=>({data:[]}),
      create:async()=>{events.push('PR created');return {data:{number:777,html_url:'https://github.com/test/repo/pull/777'}};},
      get:async()=>({data:{number:777,head:{sha:promotion},base:{sha:base},
        state:merged?'closed':'open',merged,mergeable:true,merge_commit_sha:merged?mergedSha:'6'.repeat(40)}})
    }
  }};
  const run=async(file,args,opts)=>{
    assert.equal(file,'gh');
    assert.equal(opts?.appAuth,true);
    assert.ok(args.includes('--admin'));
    assert.equal(args[args.indexOf('--match-head-commit')+1],promotion);
    events.push('merged via App');
    merged=true;
  };
  const subject=new StagingPR(run,app,{}, {owner:'test',repo:'repo'});
  subject.staging=base;
  subject.assertStaging=async sha=>{assert.equal(sha,mergedSha);events.push('staging verified');};
  subject.git=async(...args)=>{
    const cmd=args[0];
    if(cmd==='merge-base') {
      if(!merged)throw Error('Not an ancestor yet');
      return '';
    }
    if(cmd==='merge-tree')return tree;
    if(cmd==='show'){assert.equal(args[1],tree+':.github/workflows/'+workflowFile);return 'on:\n  workflow_dispatch:\n';}
    if(cmd==='-c'&&args.includes('commit-tree'))return promotion;
    if(cmd==='push'){
      events.push('push '+args.slice(1).join(' '));return '';
    }
    if(cmd==='fetch')return '';
    if(cmd==='rev-parse')return mergedSha;
    if(cmd==='cat-file')return 'tree '+tree+'\nparent '+base+'\nparent '+promotion+'\n';
    if(cmd==='tag')return 'dev-v1.0.0';
    if(cmd==='-c'&&args.includes('tag')){events.push('tag created');return '';}
    throw Error('Unexpected git command: '+args.join(' '));
  };
  let currentCalls=0;
  const result=await subject.publish({number:466,head,issue:'7064',workflowFile,
    assertCurrent:async()=>{currentCalls++;},status:async()=>{}});
  assert.deepEqual(result,{tag:'dev-v1.0.1',commit:mergedSha});
  assert.ok(currentCalls>=3);
  assert.deepEqual(events.filter(e=>e==='PR created'||e==='merged via App'||e==='staging verified'||e==='tag created'),
    ['PR created','merged via App','tag created','staging verified']);
  assert.ok(events.some(e=>e.startsWith('push ')&&e.includes('refs/heads/auto-staging/')));
  assert.ok(events.some(e=>e.startsWith('push ')&&e.includes('refs/tags/dev-v1.0.1')));
  assert.ok(!events.some(e=>e.includes(':refs/heads/staging')));
});
}

test('integration: already-merged head publishes only a tag, without another PR',async()=>{
  const staging='7'.repeat(40),head='8'.repeat(40);
  const events=[];
  const subject=new StagingPR(async()=>{throw Error('unexpected CLI')},{},{},{owner:'test',repo:'repo'});
  subject.staging=staging;
  subject.assertStaging=async()=>events.push('remote staging verified');
  subject.git=async(...args)=>{
    if(args[0]==='merge-base')return '';
    if(args[0]==='show')return 'on:\n  workflow_dispatch:\n';
    if(args[0]==='tag')return 'dev-v1.0.1';
    if(args[0]==='-c'&&args.includes('tag')){events.push('tag created');return '';}
    if(args[0]==='push'){events.push(args.slice(1).join(' '));return '';}
    throw Error('Unexpected git command: '+args.join(' '));
  };
  const result=await subject.publish({number:466,head,workflowFile:'ci-cd.yml',assertCurrent:async()=>{}});
  assert.deepEqual(result,{tag:'dev-v1.0.2',commit:staging});
  assert.ok(events.includes('remote staging verified'));
  assert.ok(events.some(e=>e.includes('refs/tags/dev-v1.0.2')));
  assert.ok(!events.some(e=>e.includes('refs/heads/staging')));
});

test('staging PR link label does not claim the promotion PR is open', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.ok(source.includes('[View PR]'));
  assert.ok(!source.includes('[Open staging PR]'));
});

test('final successful staging comment mentions original PR author, never on failures', () => {
  const source = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.ok(source.includes("process.env.STAGING_PR_AUTHOR = pr.user?.login || ''"));
  assert.ok(source.includes("!failed && process.env.STAGE_DEPLOY?.startsWith('✅')"));
  assert.ok(source.includes("**PR author:** @${process.env.STAGING_PR_AUTHOR}"));
  assert.ok(source.includes("staging deployment succeeded; please verify the application."));
  assert.ok(source.includes("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}"));
  assert.ok(!source.includes("POST /repos/{owner}/{repo}/issues/comments"));
});

test('discovery and promotion share all four supported workflow filenames', () => {
  const main = fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  const promotion = fs.readFileSync(path.join(__dirname,'staging-pr.cjs'),'utf8');
  assert.ok(main.includes("['cicd.yml', 'ci-cd.yml', 'cicd.yaml', 'ci-cd.yaml']"));
  assert.ok(main.includes('const workflowFile = available[0]'));
  assert.ok(main.includes('workflow_id: workflowFile'));
  assert.ok(main.includes('workflowFile, assertCurrent'));
  assert.ok(promotion.includes("DEPLOY_WORKFLOWS.includes(workflowFile)"));
  assert.ok(promotion.includes("' :.github/workflows/'")===false);
  assert.ok(promotion.includes("tree + ':.github/workflows/' + workflowFile"));
});

test('force staging command trigger is exact or followed by a space, never an arbitrary prefix', () => {
  for (const file of [
    '../.github/workflows/reusable-staging-deploy.yml',
    'caller.yml'
  ]) {
    const source = fs.readFileSync(path.join(__dirname,file),'utf8');
    assert.ok(source.includes("github.event.comment.body == '/force-deploy-staging'"));
    assert.ok(source.includes("startsWith(github.event.comment.body, '/force-deploy-staging '"));
    assert.ok(!source.includes("startsWith(github.event.comment.body, '/force-deploy-staging')"));
  }
  const eligible = body => body === '/force-deploy-staging' ||
    body.startsWith('/force-deploy-staging ');
  for (const invalid of ['/force-deploy-stagingoops','/force-deploy-staging-x','/force-deploy-stagingfoo']) {
    assert.equal(eligible(invalid),false);
  }
  assert.equal(eligible('/force-deploy-staging reason'),true);
  assert.equal(eligible('/force-deploy-staging'),true);
});

test('already-merged snapshot without dispatchable ci-cd.yml never creates a tag',async()=>{
  const staging='7'.repeat(40),head='8'.repeat(40);
  const events=[];
  const subject=new StagingPR(async()=>{throw Error('unexpected CLI')},{},{},{owner:'test',repo:'repo'});
  subject.staging=staging;
  subject.assertStaging=async()=>events.push('staging verified');
  subject.git=async(...args)=>{
    events.push(args.join(' '));
    if(args[0]==='merge-base')return '';
    if(args[0]==='show')throw new Error('Missing selected CI/CD workflow');
    throw Error('Unexpected call after missing workflow: '+args.join(' '));
  };
  await assert.rejects(
    subject.publish({number:466,head,workflowFile:'ci-cd.yml',assertCurrent:async()=>{}}),
    /existing staging snapshot lacks workflow_dispatch.*ci-cd\.yml/);
  assert.ok(events.some(x=>x.includes(':.github/workflows/ci-cd.yml')));
  assert.ok(!events.some(x=>x.includes('tag')));
  assert.ok(!events.some(x=>x.startsWith('push')));
});

const {refreshStagingCheck} = require('./auto-staging-deploy.cjs');
function stagingCheckFixture(status, conclusion, runAttempt = 1) {
  return {id:10, path:'.github/workflows/check-commits-in-staging.yml', head_sha:SHA,
    pull_requests:[{number:1}], status, conclusion, run_attempt:runAttempt};
}
test('post-deployment check skips already successful workflow', async () => {
  const result=await refreshStagingCheck({head:SHA,number:1,
    pages:async()=>[stagingCheckFixture('completed','success')],
    request:async()=>assert.fail('must not rerun')});
  assert.match(result,/passed/);
});
test('post-deployment check waits for rerun and confirms success', async () => {
  let polls=0,reruns=0;
  const result=await refreshStagingCheck({head:SHA,number:1,
    pages:async route=>route.endsWith('/jobs')?[{id:11,name:'check-commits',status:'completed',conclusion:'failure'}]:
      [stagingCheckFixture('completed','failure')],
    request:async(route,args)=>{
      if(route.endsWith('/rerun')) {reruns++;assert.equal(args.job_id,11);return {data:{}};}
      if(route.endsWith('/actions/runs/{run_id}'))return {data:++polls===1?
        {status:'in_progress',run_attempt:2}:{status:'completed',conclusion:'success',run_attempt:2}};
      assert.fail(route);
    },sleep:async()=>{},now:()=>0});
  assert.match(result,/passed/);
  assert.equal(reruns,1);
});
test('failed rerun is reported independently of successful deployment', async () => {
  const result=await refreshStagingCheck({head:SHA,number:1,
    pages:async route=>route.endsWith('/jobs')?[{id:11,name:'check-commits',status:'completed',conclusion:'failure'}]:
      [stagingCheckFixture('completed','failure')],
    request:async route=>route.endsWith('/rerun')?{data:{}}:
      {data:{status:'completed',conclusion:'failure',run_attempt:2}},
    sleep:async()=>{},now:()=>0});
  assert.match(result,/did not pass|failure/);
  assert.doesNotMatch(result,/passed/);
});
test('concurrent check rerun rejection is reconciled and observed', async () => {
  let reads=0;
  const result=await refreshStagingCheck({head:SHA,number:1,
    pages:async route=>route.endsWith('/jobs')?[{id:11,name:'check-commits',status:'completed',conclusion:'failure'}]:
      [++reads===1?stagingCheckFixture('completed','failure'):stagingCheckFixture('in_progress',null,2)],
    request:async route=>{
      if(route.endsWith('/rerun'))throw Object.assign(new Error('already running'),{status:403});
      return {data:{status:'completed',conclusion:'success',run_attempt:2}};
    },sleep:async()=>{},now:()=>0});
  assert.match(result,/passed/);
});
test('post-deployment check times out with pending state rather than falsely passing', async () => {
  let time=0;
  const result=await refreshStagingCheck({head:SHA,number:1,
    pages:async()=>[stagingCheckFixture('queued',null)],
    request:async()=>({data:{status:'in_progress',run_attempt:1}}),
    sleep:async()=>{time+=60000;},now:()=>time});
  assert.match(result,/pending/);
});
test('unrelated rerun rejection is not reported as queued', async () => {
  await assert.rejects(refreshStagingCheck({head:SHA,number:1,
    pages:async route=>route.endsWith('/jobs')?[{id:11,name:'check-commits',status:'completed',conclusion:'failure'}]:
      [stagingCheckFixture('completed','failure')],
    request:async()=>{throw Object.assign(new Error('Forbidden'),{status:403});}}),/Forbidden/);
});


const {parseConfig, chooseTargets, promptTargets, nextTargetTag} = require('./deployment-targets.cjs');
const multiConfig = {targets:{
  appengine:{tagPrefix:'dev_appengine-',jobName:'Deploy to EKS Staging (App Engine service)'},
  compute:{tagPrefix:'dev_compute-',jobName:'Deploy to EKS Staging (Compute Engine service)'}
}};
test('multi-service configuration and explicit target selection', () => {
  const targets = parseConfig(JSON.stringify(multiConfig));
  assert.deepEqual(chooseTargets('',targets),[]);
  assert.deepEqual(chooseTargets('appengine',targets),['appengine']);
  assert.deepEqual(chooseTargets('compute,appengine',targets),['compute','appengine']);
  assert.deepEqual(chooseTargets('all',targets),['appengine','compute']);
  assert.throws(()=>chooseTargets('compute,compute',targets),/Invalid deployment target/);
  assert.throws(()=>chooseTargets('unknown',targets),/Invalid deployment target/);
  assert.match(promptTargets('ParasGoyalEsb',targets),/@ParasGoyalEsb/);
  assert.match(promptTargets('ParasGoyalEsb',targets),/\/deploy-staging appengine,compute/);
  assert.match(promptTargets('ParasGoyalEsb',targets),/\/deploy-staging all/);
});
test('single target config allows bare staging command', () => {
  const targets=parseConfig(JSON.stringify({targets:{compute:multiConfig.targets.compute}}));
  assert.deepEqual(chooseTargets('',targets),['compute']);
  assert.deepEqual(chooseTargets('all',targets),['compute']);
});
test('reject malformed and duplicate deployment target config', () => {
  assert.throws(()=>parseConfig(JSON.stringify({targets:{compute:{tagPrefix:'prod_',jobName:'x'}}})),/Invalid/);
  assert.throws(()=>parseConfig(JSON.stringify({targets:{appengine:multiConfig.targets.compute,compute:multiConfig.targets.compute}})),/Invalid/);
  assert.throws(()=>parseConfig(JSON.stringify({targets:{compute:{tagPrefix:'dev_compute-'}}})),/Invalid/);
});
test('service-specific tags retain repository version-width convention', () => {
  assert.equal(nextTargetTag('dev_appengine-',['dev_appengine-0.0.09','dev_appengine-0.0.10']),'dev_appengine-0.0.11');
  assert.equal(nextTargetTag('dev_compute-',['dev_compute-0.0.09']),'dev_compute-0.0.10');
  assert.equal(nextTargetTag('dev_compute-',[]),'dev_compute-0.0.1');
  assert.throws(()=>nextTargetTag('prod_',[]),/Invalid/);
});
test('explicit staging target commands are recognized by both reusable and caller workflows', () => {
  for(const file of ['caller.yml','../.github/workflows/reusable-staging-deploy.yml']){
    const contents=fs.readFileSync(path.join(__dirname,file),'utf8');
    assert.match(contents,/startsWith\(github\.event\.comment\.body, '\/deploy-staging '/);
  }
  const implementation=fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(implementation,/normalCommand/);
  assert.match(implementation,/promptTargets\(/);
  assert.match(implementation,/targetMap\[target\]\.jobName/);
  assert.match(implementation,/j\.conclusion === 'success'/);
  assert.match(implementation,/await git\.tagPromoted/);
  assert.match(implementation,/refreshStagingCheck/);
});


test('reuse of successful deployment skips tip guard, but dispatch requires it', () => {
  const source=fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  const begin=source.indexOf('for (const [index, target] of selected.entries())');
  const dispatch=source.indexOf("await request('POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches'",begin);
  assert.ok(begin>0 && dispatch>begin);
  const prefix=source.slice(begin,dispatch);
  assert.ok(!/await git\.assertStaging\(commit\)/.test(prefix.slice(0,prefix.indexOf("if (!deployment || deployment.status === 'completed')"))));
  assert.match(prefix,/await git\.assertStaging\(commit\);\s*await assertCurrent\(\);/);
  assert.match(source,/await assertCurrent\(\);\s*let verified = deployment\.conclusion/);
});
test('aggregate success and author mention occur only after all selected targets pass', () => {
  const source=fs.readFileSync(path.join(__dirname,'auto-staging-deploy.cjs'),'utf8');
  assert.match(source,/results\.length === selected\.length && results\.every\(r => r\.state === 'success'\)/);
  assert.match(source,/await assertCurrent\(\);\s*process\.env\.STAGE_DEPLOY = '✅ All selected staging targets deployed'/);
  assert.match(source,/if \(results\.length !== selected\.length \|\| results\.some\(r => r\.state !== 'success'\)\)/);
});


test('multi-target expansion accepts established backend version formats', () => {
  const targets = require('./repository-targets.json');
  for (const repo of ['building-blocks','whatsapp-notifications-webhook-service','esbproductengine','esb-shipping-service']) {
    const cfg = parseConfig(JSON.stringify(targets['Eshopbox-Enginnering/' + repo]));
    assert.equal(Object.keys(cfg).length,2);
    assert.deepEqual(chooseTargets('all',cfg),Object.keys(cfg));
  }
  assert.equal(nextTargetTag('dev_bb-',['dev_bb-v1.1.16','dev_bb-0.0.1'],'v3'),'dev_bb-v1.1.17');
  assert.equal(nextTargetTag('dev_cron-',['dev_cron-v1.1.0'],'v3'),'dev_cron-v1.1.1');
  assert.equal(nextTargetTag('dev_webhook-',['dev_webhook-v1.0.41'],'v3'),'dev_webhook-v1.0.42');
  assert.equal(nextTargetTag('dev_notification-',['dev_notification-v1.0.43'],'v3'),'dev_notification-v1.0.44');
  assert.equal(nextTargetTag('dev-',['dev-v23.458','dev-v3.9.12','dev_packages-0.0.64'],'v2'),'dev-v23.459');
  assert.equal(nextTargetTag('dev_packages-',['dev_packages-0.0.64'],'plain3'),'dev_packages-0.0.65');
  assert.equal(nextTargetTag('dev-',['dev-v1.4.1121'],'v3'),'dev-v1.4.1122');
  assert.equal(nextTargetTag('dev_backend-',['dev_backend-v1.0.25'],'v3'),'dev_backend-v1.0.26');
  assert.throws(()=>parseConfig(JSON.stringify({targets:{invalid:{tagPrefix:'prod-',versionFormat:'v3',jobName:'x'}}})),/Invalid/);
  assert.throws(()=>parseConfig(JSON.stringify({targets:{invalid:{tagPrefix:'dev-',versionFormat:'v4',jobName:'x'}}})),/Invalid/);
});
