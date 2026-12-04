'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const {parseConfig, chooseTargets, promptTargets} = require('./deployment-targets.cjs');
const execute = promisify(execFile);
const STAGING_CHECK = 'Check PR commits exist in staging';
const STAGING_WORKFLOW = '.github/workflows/check-commits-in-staging.yml';
const CODEX_AUTHORS = new Set(['chatgpt-codex-connector[bot]', 'codex[agent]']);
const WORKFLOW = 'cicd.yml'; // Legacy StagingGit.publish default.
const DEPLOY_WORKFLOWS = ['cicd.yml', 'ci-cd.yml', 'cicd.yaml', 'ci-cd.yaml'];
const time = value => Date.parse(value || '') || 0;
// GitHub supplies the authenticated login. Codex agent identities need not have
// the same REST user.type as the connector bot.
const bot = value => CODEX_AUTHORS.has(value.user?.login);
const workflowPath = run => (run.path || '').split('@')[0];
const stagingWorkflow = run => workflowPath(run) === STAGING_WORKFLOW;
const newest = values => [...values].sort((a, b) => Number(b.id) - Number(a.id))[0];
const latestChecks = checks => {
  const groups = new Map();
  for (const check of checks) {
    const key = `${check.name}:${check.app?.id}`;
    groups.set(key, newest([...(groups.has(key) ? [groups.get(key)] : []), check]));
  }
  return [...groups.values()];
};

async function command(file, args, cwd, { stagingAuth = false, appAuth = false } = {}) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
  if (appAuth) {
    if (!env.STAGING_DEPLOY_APP_TOKEN) throw new Error('Organization App token is missing for staging PR merge.');
    env.GH_TOKEN = env.STAGING_DEPLOY_APP_TOKEN;
  }
  if (stagingAuth) {
    if (!env.STAGING_PUSH_TOKEN) throw new Error('Staging branch writer token is missing.');
    const key = `http.${new URL(process.env.GITHUB_SERVER_URL || 'https://github.com').origin}/.extraheader`;
    // Reset checkout's header, then override it in this process only. Never
    // persist the App credential or use it to push a tag (which would auto-run CI).
    env.GIT_CONFIG_COUNT = '2';
    env.GIT_CONFIG_KEY_0 = key;
    env.GIT_CONFIG_VALUE_0 = '';
    env.GIT_CONFIG_KEY_1 = key;
    env.GIT_CONFIG_VALUE_1 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${env.STAGING_PUSH_TOKEN}`).toString('base64')}`;
  }
  const { stdout } = await execute(file, args, {
    cwd, maxBuffer: 16 * 1024 * 1024,
    // Do not allow runner-global hooks, attributes, or custom merge drivers.
    env,
  });
  return stdout;
}

function verifyCodex({ head, comments, reviews, reactions, requestId }) {
  const requests = comments.filter(c => /(^|\n)\s*@codex\s+review\b/i.test(c.body || ''));
  const latestRequest = [...requests].sort((a, b) => time(b.created_at) - time(a.created_at) || Number(b.id) - Number(a.id))[0];
  const receipts = [
    ...reviews.filter(bot).map(r => ({ ...r, date: r.submitted_at, sha: r.commit_id })),
    ...comments.filter(bot).filter(c => !c.body.includes('codex-review-state:v1')).map(c => ({ ...c, date: c.created_at })),
  ].sort((a, b) => time(b.date) - time(a.date) || Number(b.id) - Number(a.id));
  const latest = receipts[0];
  const reviewed = latest?.sha || latest?.body.match(/\bReviewed\s+(?:commit\s*:|at\b)[\s*`_]*([a-f0-9]{7,40})\b/i)?.[1];
  if (latest && reviewed && head.startsWith(reviewed) &&
      /\bDidn['’]t find any major issues\b/i.test(latest.body) &&
      time(latest.date) >= time(latestRequest?.created_at)) return;

  // A reaction has no commit_id. Bind it to the current head through Codex's
  // authenticated summary; never infer its SHA from a commit's author date.
  const summaries = comments.filter(bot).flatMap(c => {
    const match = c.body.match(/<!-- codex-review-state:v1 (.*?) -->/s);
    if (!match) return [];
    try { return [{ state: JSON.parse(match[1]).code_review, date: c.updated_at || c.created_at }]; }
    catch { return []; }
  }).sort((a, b) => time(b.date) - time(a.date));
  const summary = summaries[0];
  const approval = reactions.filter(r => bot(r) && r.content === '+1' && time(r.created_at) >= time(latestRequest?.created_at))
    .sort((a, b) => time(b.created_at) - time(a.created_at))[0];
  const explicitHead = latestRequest?.body.match(/@codex\s+review\s+([a-f0-9]{40})\b/i)?.[1] === head;
  const bound = summary?.state?.commit_sha === head && summary.state.status === 'completed' &&
    summary.state.has_any_findings === false && summary.state.has_unresolved_findings === false &&
    time(summary.date) >= time(latestRequest?.created_at);
  // Current Codex emits a trusted machine-readable review summary after
  // automatic PR review, even when no explicit @codex request or bot reaction
  // exists. A completed, finding-free summary for this exact head is clearance.
  // Still reject older summaries when a newer review was requested.
  if (bound) return;
  if (latestRequest && latestRequest.id === requestId && approval && explicitHead &&
      (!latest || time(latest.date) <= time(approval.created_at))) return;
  throw new Error(`Codex has not cleared PR head ${head}. The latest Codex review must say "Didn't find any major issues" for this SHA, or Codex must react 👍 to the latest @codex review request with a summary bound to this SHA. Request a fresh @codex review if the head changed.`);
}

function verifyChecks({ head, number, protection, rules, checks, statuses, runs }) {
  const applicable = runs.filter(r => r.head_sha === head && r.event === 'pull_request' &&
    (r.pull_requests || []).some(pr => pr.number === number));
  const required = [
    ...(protection?.requiresStatusChecks ? protection.requiredStatusChecks.map(c => ({ context: c.context, integration_id: c.app?.databaseId })) : []),
    ...rules.filter(r => r.type === 'required_status_checks').flatMap(r => r.parameters.required_status_checks),
  ];
  const requiredWorkflows = rules.filter(r => r.type === 'workflows').flatMap(r => r.parameters.workflows);
  const problems = [];
  const stagingSuites = new Set(applicable.filter(stagingWorkflow).map(r => r.check_suite_id));
  for (const expected of required) {
    const matching = checks.filter(c => c.name === expected.context &&
      (expected.integration_id == null || expected.integration_id < 0 || c.app?.id === expected.integration_id));
    // check-commits is the staging-presence gate: it must fail until this
    // deployment promotes the reviewed PR commit to staging. Exempt only
    // these known contexts from the *pre-promotion* gate, not from branch
    // protection or post-deployment verification.
    const stagingPresenceContext = /^(?:check-commits|check-commits-in-staging|Check PR commits exist in staging)(?: \/ .+)?$/i.test(expected.context);
    if (stagingPresenceContext) continue;
    const currentChecks = latestChecks(matching);
    const status = newest(statuses.filter(s => s.context === expected.context));
    if (!currentChecks.length && !status) problems.push(`${expected.context}: missing`);
    for (const check of currentChecks) {
      if (check.status !== 'completed' || !['success','skipped','neutral'].includes(check.conclusion)) problems.push(`${expected.context}: ${check.conclusion || check.status}`);
    }
    // When both a status and a check run use the same context, both must pass.
    if (status && status.state !== 'success') problems.push(`${expected.context}: ${status.state}`);
    if (expected.integration_id > 0 && !currentChecks.length) problems.push(`${expected.context}: missing result from required app ${expected.integration_id}`);
  }
  for (const expected of requiredWorkflows) {
    if (expected.path === STAGING_WORKFLOW) continue;
    const run = newest(applicable.filter(r => workflowPath(r) === expected.path));
    if (!run) { problems.push(`${expected.path}: missing required workflow`); continue; }
    if (run.status !== 'completed' || !['success','skipped','neutral'].includes(run.conclusion)) problems.push(`${expected.path}: ${run.conclusion || run.status}`);
    const jobs = latestChecks(checks.filter(c => c.check_suite?.id === run.check_suite_id));
    if (!jobs.length) problems.push(`${expected.path}: missing job checks`);
    for (const check of jobs) {
      if (check.status !== 'completed' || !['success','skipped','neutral'].includes(check.conclusion)) problems.push(`${check.name}: ${check.conclusion || check.status}`);
    }
  }
  if (problems.length) throw new Error(`Required checks are not green:\n${[...new Set(problems)].map(p => `- ${p}`).join('\n')}`);
}

function nextTag(tags) {
  const versions = tags.map(tag => /^dev-v(\d+)\.(\d+)\.(\d+)$/.exec(tag)).filter(Boolean)
    .map(m => m.slice(1).map(BigInt)).sort((a, b) => {
      for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? -1 : 1;
      return 0;
    });
  const [major, minor, patch] = versions[0] || [0n, 0n, 0n];
  return `dev-v${major}.${minor}.${patch + 1n}`;
}

class StagingGit {
  constructor(run, { useStagingApp = false } = {}) { this.run = run; this.useStagingApp = useStagingApp; }
  async git(...args) { return this.run('git', ['-c', 'core.hooksPath=/dev/null', ...args]); }
  async prepare(number, head) {
    await this.git('fetch', '--no-recurse-submodules', 'origin',
      '+refs/heads/staging:refs/remotes/origin/staging',
      `+refs/pull/${number}/head:refs/auto-staging/pr-head`, '+refs/tags/*:refs/tags/*');
    const fetched = (await this.git('rev-parse', 'refs/auto-staging/pr-head')).trim();
    if (fetched !== head) throw new Error('PR head changed while fetching. Retry /deploy-staging after the new head is reviewed.');
    this.staging = (await this.git('rev-parse', 'refs/remotes/origin/staging')).trim();
    return this.staging;
  }
  async existing(number, head) {
    const tags = (await this.git('for-each-ref', '--sort=-creatordate', '--format=%(refname:short)', 'refs/tags/dev-v*')).trim().split('\n').filter(Boolean);
    for (const tag of tags) {
      if (!/^dev-v\d+\.\d+\.\d+$/.test(tag)) continue;
      const type = (await this.git('cat-file', '-t', `refs/tags/${tag}`)).trim();
      if (type !== 'tag') continue;
      const body = await this.git('cat-file', '-p', `refs/tags/${tag}`);
      if (!body.includes(`auto-staging-deploy:v1 ${JSON.stringify({ pr: number, head })}`)) continue;
      const commit = (await this.git('rev-parse', `${tag}^{commit}`)).trim();
      try {
        await this.git('merge-base', '--is-ancestor', head, commit);
        await this.git('merge-base', '--is-ancestor', commit, this.staging);
      } catch { continue; }
      return { tag, commit };
    }
  }
  async assertStaging(commit) {
    const remote = (await this.git('ls-remote', 'origin', 'refs/heads/staging')).trim().split(/\s+/)[0];
    if (remote !== commit) throw new Error('Staging advanced before dispatch. Retry /deploy-staging to tag its current snapshot instead of deploying an older one.');
  }
  async publish({ number, head, issue, assertCurrent, workflowFile = WORKFLOW }) {
    let tree;
    try {
      tree = (await this.git('merge-tree', '--write-tree', '--name-only', '-z', this.staging, head)).split('\0')[0].trim();
    } catch (error) {
      if (error.code !== 1 && error.status !== 1) throw error;
      const fields = String(error.stdout || '').split('\0');
      const files = fields.slice(1, fields.indexOf('', 1)).filter(Boolean);
      const branch = `conflict/resolved/${issue || '<issue-no>'}`;
      throw new Error(`Merge conflict in staging. Conflicting files:\n${files.map(f => `- ${JSON.stringify(f)}`).join('\n')}\n\nResolve manually on a branch from staging:\n\n\`\`\`sh\ngit fetch origin staging pull/${number}/head\ngit switch -c ${branch} origin/staging\ngit merge --no-ff ${head}\n# Resolve the files above, then git add the resolved paths.\ngit commit\ngit push -u origin ${branch}\ngh pr create --base staging --head ${branch}\n\`\`\`\n\nMerge that conflict-resolution PR into staging, then comment /deploy-staging on this PR again. Do not merge staging into the feature branch or push to main.`);
    }
    if (!/^[a-f0-9]{40,64}$/.test(tree)) throw new Error('Git did not return a valid merge tree.');
    let workflow;
    try { workflow = await this.git('show', `${tree}:.github/workflows/${workflowFile}`); }
    catch { throw new Error(`The staging merge does not contain .github/workflows/${workflowFile}. No refs were pushed.`); }
    if (!/^\s+workflow_dispatch\s*:/m.test(workflow)) throw new Error(`${workflowFile} on the staging merge must enable workflow_dispatch. No refs were pushed.`);
    let commit = this.staging;
    try { await this.git('merge-base', '--is-ancestor', head, this.staging); }
    catch {
      commit = (await this.git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
        'commit-tree', tree, '-p', this.staging, '-p', head, '-m', `Merge PR #${number} into staging`)).trim();
    }
    const tag = nextTag((await this.git('tag', '--list', 'dev-v*')).trim().split('\n'));
    await this.git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'tag', '-a', tag, commit, '-m', `auto-staging-deploy:v1 ${JSON.stringify({ pr: number, head })}`);
    await assertCurrent();
    // No force push: a concurrent staging update or tag collision fails the
    // entire atomic transaction. Feature refs and main are never push targets.
    if (this.useStagingApp) {
      await this.run('git', ['-c', 'core.hooksPath=/dev/null', 'push', 'origin', `${commit}:refs/heads/staging`], { stagingAuth: true });
      // GITHUB_TOKEN suppresses tag-push workflows, so the explicit dispatch is
      // the only deployment. A failed tag push stops and can be retried safely.
      await this.git('push', 'origin', `refs/tags/${tag}:refs/tags/${tag}`);
    } else {
      await this.git('push', '--atomic', 'origin', `${commit}:refs/heads/staging`, `refs/tags/${tag}:refs/tags/${tag}`);
    }
    this.staging = commit;
    return { tag, commit };
  }
}

// Codex sometimes reports exhausted review quota using a plain bot comment
// instead of the structured unavailable receipt. Bind this exact bot signal
// to the current PR head via its authenticated, failed review summary.
function hasCodexQuotaEvidence({comments, head, latestRequestAt = 0, prCreatedAt = 0}) {
  const trusted = comments.filter(c =>
    ['chatgpt-codex-connector[bot]', 'codex[agent]'].includes(c.user?.login));
  const floor = Math.max(latestRequestAt, prCreatedAt);
  return trusted.some(c => {
    const created = time(c.created_at);
    if (created < floor) return false;
    const body = (c.body || '').trim();
    const structured = body.match(/<!-- codex-review-unavailable:v1 (\{[^\n]*\}) -->/);
    if (structured) {
      try {
        const receipt = JSON.parse(structured[1]);
        if (receipt.status === 'rate_limited' && receipt.commit_sha === head) return true;
      } catch {}
    }
    if (!/^You have reached your Codex usage limits for code reviews\. You can see your limits in the \[Codex usage dashboard\]\(https:\/\/chatgpt\.com\/codex\/cloud\/settings\/usage\)\.$/.test(body))
      return false;
    return trusted.some(summary => {
      if (time(summary.created_at) < floor || time(summary.created_at) > created) return false;
      const match = (summary.body || '').match(/<!-- codex-review-state:v1 (\{[^\n]*\}) -->/);
      if (!match) return false;
      try {
        const state = JSON.parse(match[1]).code_review;
        return state?.commit_sha === head && state.status === 'failed';
      } catch { return false; }
    });
  });
}

async function refreshStagingCheck({ pages, request, head, number, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now }) {
  const findRun = async () => newest((await pages('GET /repos/{owner}/{repo}/actions/runs', { head_sha: head }))
    .filter(r => stagingWorkflow(r) && r.head_sha === head && (r.pull_requests || []).some(p => p.number === number)));
  const staging = await findRun();
  if (!staging) throw new Error('Staging-presence workflow not found for this PR head.');
  if (staging.status === 'completed' && staging.conclusion === 'success') return '✅ Staging-presence check passed';

  let rerunRequested = false;
  if (staging.status === 'completed') {
    const jobs = await pages('GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs', { run_id: staging.id, filter: 'latest' });
    const job = newest(jobs.filter(j => j.name === 'check-commits' || j.name === STAGING_CHECK));
    if (!job) throw new Error('Staging-presence check job not found.');
    if (job.status === 'completed' && job.conclusion !== 'success') {
      try {
        await request('POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun', { job_id: job.id });
        rerunRequested = true;
      } catch (error) {
        // A concurrent rerun may have started between inspection and POST.
        if (![403, 409, 422].includes(error.status)) throw error;
        const current = await findRun();
        if (current?.status === 'completed' && current.conclusion === 'success') return '✅ Staging-presence check passed';
        if (!current || current.status === 'completed') throw error;
      }
    }
  }

  // Observe the original PR run, not unrelated runs on staging; never mark the
  // deployment failed because post-deploy verification is slow or unsuccessful.
  const deadline = now() + 3 * 60 * 1000;
  let sawRunInProgress = staging.status !== 'completed';
  do {
    const current = await request('GET /repos/{owner}/{repo}/actions/runs/{run_id}', { run_id: staging.id });
    const run = current.data;
    if (run.status !== 'completed') sawRunInProgress = true;
    if (run.status === 'completed' && (!rerunRequested || sawRunInProgress || Number(run.run_attempt || 1) > Number(staging.run_attempt || 1))) {
      return run.conclusion === 'success'
        ? '✅ Staging-presence check passed'
        : '⚠️ Staging-presence check ' + (run.conclusion || 'did not pass') + '; review the original PR check';
    }
    if (now() >= deadline) break;
    await sleep(5000);
  } while (true);
  return '⏳ Staging-presence check rerun pending; verify the original PR check';
}
async function deploy({ github, context, core, git, command: run, forceDeployUsers = process.env.FORCE_DEPLOY_USERS || '', sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now }) {
  const event = context.payload;
  if (context.eventName !== 'issue_comment' || event.action !== 'created' || !event.issue?.pull_request) return;
  const forceCommand = /^\/force-deploy-staging(?:\s+([\s\S]*))?$/.exec(event.comment?.body || '');
  const normalCommand = /^\/deploy-staging(?:\s+(.+))?$/.exec(event.comment?.body || '');
  if (!normalCommand && !forceCommand) return;
  const force = Boolean(forceCommand);
  const reason = forceCommand?.[1]?.trim();
  const actor = event.comment.user.login;
  const repo = context.repo;
  const number = event.issue.number;
  const request = (route, args = {}) => github.request(route, { ...repo, ...args });
  const pages = (route, args = {}) => github.paginate(route, { ...repo, per_page: 100, ...args });
  const statusMarker = '<!-- central-staging-deploy:v1 -->';
  const statusUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}`;
  // Acknowledgment runs before checkout, token minting and queued deployment.
  // Every invocation owns its own comment; never edit an earlier run's status.
  const statusId = Number(process.env.STAGING_ACK_COMMENT_ID);
  if (!Number.isSafeInteger(statusId) || statusId <= 0)
    throw new Error('Missing staging deployment acknowledgment comment ID.');
  let stage = '⏳ Initializing';
  let postDeployCheck = '';
  const status = async (message) => {
    const previousStage = stage;
    stage = message;
    const failed = message.startsWith('❌');
    const failedStep = !failed ? '' :
      /required checks/i.test(message) ? 'checks' :
      /staging PR|staging branch|merge|conflict/i.test(message) ? 'staging' :
      /deploy|CI\/CD|tag/i.test(message) ? 'deploy' :
      /preparing protected staging/i.test(previousStage) ? 'staging' :
      /dispatching CI\/CD|deployment/i.test(previousStage) ? 'deploy' :
      /validating requester|review/i.test(previousStage) ? 'review' : 'checks';
    const stepState = (value, key) => {
      if (failed && failedStep === key) return '❌ Failed';
      if (value) return value;
      return failed ? '⏭️ Not started' : '⏳ Waiting';
    };
    const body = `${statusMarker}
<!-- central-staging-run:${context.runId} -->
## 🚀 Staging deployment
**Status:** ${stage}

| Step | Result |
|---|---|
| Authorization & review | ${stepState(process.env.STAGE_REVIEW, 'review')} |
| Required checks | ${stepState(process.env.STAGE_CHECKS, 'checks')} |
| Staging PR | ${stepState(process.env.STAGE_PR, 'staging')} |
| Tag & CI/CD | ${stepState(process.env.STAGE_DEPLOY, 'deploy')} |

**Workflow run:** [View execution](${statusUrl}/actions/runs/${context.runId})
${process.env.STAGING_TARGET_RESULTS ? '**Deployment targets:**\n' + process.env.STAGING_TARGET_RESULTS + '\n' : ''}
${process.env.STAGING_PR_URL ? `**Staging PR:** [View PR](${process.env.STAGING_PR_URL})\n` : ''}${!process.env.STAGING_TARGETS && process.env.STAGING_TAG ? `**Tag:** ${process.env.STAGING_RUN_URL ? `[${process.env.STAGING_TAG} — View deployment](${process.env.STAGING_RUN_URL})` : `\`${process.env.STAGING_TAG}\` (awaiting CI/CD run)`}\n` : ''}${!process.env.STAGING_TARGETS && process.env.STAGING_RUN_URL ? `**CI/CD:** [View staging run](${process.env.STAGING_RUN_URL})\n` : ''}
${!failed && process.env.STAGE_DEPLOY?.startsWith('✅') && /^[A-Za-z0-9-]+$/.test(process.env.STAGING_PR_AUTHOR || '') ? `**PR author:** @${process.env.STAGING_PR_AUTHOR} — staging deployment succeeded; please verify the application.\n` : ''}
${postDeployCheck ? `**Post-deployment validation:** ${postDeployCheck}\n` : ''}
${failed ? '**Action required:** Review the failure and retry \`/deploy-staging\` after fixing it.' : ''}`;
    await request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', { comment_id: statusId, body });
  };
  const comment = body => status(body.startsWith('Staging deployment stopped:') ? `❌ ${body.replace('Staging deployment stopped:', '').trim()}` : body);

  const getPR = async () => (await request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { pull_number: number })).data;
  let published;
  try {
    await status('⏳ Validating requester, PR and review');
    const access = (await request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', { username: event.comment.user.login })).data;
    if (!['write', 'maintain', 'admin'].includes(access.permission)) throw new Error(`@${actor} needs repository write access to deploy to staging.`);
    if (force) {
      const allowed = new Set(forceDeployUsers.split(/[\s,]+/).filter(Boolean).map(user => user.toLowerCase()));
      if (!allowed.has(actor.toLowerCase())) throw new Error(`@${actor} is not listed in the FORCE_DEPLOY_USERS repository variable. Force deployment is not allowed.`);
      if (!reason) throw new Error('A reason is required. Use /force-deploy-staging <reason>.');
    }
    const pr = await getPR();
    // Mention only the original main PR author after confirmed CI/CD success.
    process.env.STAGING_PR_AUTHOR = pr.user?.login || '';
    if (pr.state !== 'open' || pr.base.ref !== 'main') throw new Error('Only open PRs targeting main can deploy to staging.');
    // Re-publishing fork code as a same-repository branch would grant its
    // staging pull_request checks higher privileges than the original fork PR.
    if (pr.head.repo?.id !== pr.base.repo?.id)
      throw new Error('Fork pull requests cannot be promoted automatically: the staging PR would lose fork security restrictions. Use a trusted in-repository feature branch after review.');
    const head = pr.head.sha;
    const configured = JSON.parse(fs.readFileSync(path.join(__dirname, 'repository-targets.json'), 'utf8'))[repo.owner + '/' + repo.repo];
    const targetMap = configured ? parseConfig(JSON.stringify(configured)) : null;
    if (force && targetMap) throw Error('Force deployment with multiple targets is not supported. Use /deploy-staging with explicit targets.');
    if (!targetMap && normalCommand?.[1]) throw Error('This repository has one deployment target. Use /deploy-staging without arguments.');
    let selected;
    try {
      selected = targetMap ? chooseTargets(normalCommand?.[1] || '', targetMap) : ['default'];
    } catch (error) {
      if (!targetMap) throw error;
      await status('⚠️ ' + error.message + '\n\n' + promptTargets(pr.user?.login || actor, targetMap));
      return;
    }
    if (!selected.length) {
      await status(promptTargets(pr.user?.login || actor, targetMap));
      return;
    }
    if (targetMap) process.env.STAGING_TARGETS = selected.join(', ');
    const assertCurrent = async () => {
      const current = await getPR();
      if (current.state !== 'open' || current.base.ref !== 'main' || current.head.sha !== head) throw new Error('PR head changed or PR is no longer open against main. Retry /deploy-staging after reviewing the current head.');
    };
    const reviewGates = async () => {
      const comments = await pages('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { issue_number: number });
      const reviews = await pages('GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', { pull_number: number });
      const latestRequest = comments.filter(c => /(^|\n)\s*@codex\s+review\b/i.test(c.body || ''))
        .sort((a, b) => time(b.created_at) - time(a.created_at) || Number(b.id) - Number(a.id))[0];
      const reactions = latestRequest ? await pages('GET /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions', { comment_id: latestRequest.id }) : [];
      try {
        verifyCodex({ head, comments, reviews, reactions, requestId: latestRequest?.id });
      } catch (codexError) {
        // Only verified quota exhaustion from the Codex bot, on the current
        // commit, can enable the human-review fallback. Generic error prose,
        // ordinary review findings and unrelated historical quotas cannot.
        const quotaEvidence = hasCodexQuotaEvidence({
          comments, head,
          latestRequestAt: time(latestRequest?.created_at),
          prCreatedAt: time(pr.created_at)
        });
        if (!quotaEvidence) throw codexError;
        const human = [...reviews].filter(r => r.state === 'APPROVED' && r.commit_id === head &&
          r.user?.login !== pr.user.login && time(r.submitted_at) >= time(pr.created_at))
          .sort((a,b) => time(b.submitted_at) - time(a.submitted_at));
        const latestHuman = human[0];
        if (!latestHuman) throw new Error('Codex quota exhausted: an authorized human approval on the current head is required.');
        const permission = (await request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', { username: latestHuman.user.login })).data.permission;
        if (!['write', 'maintain', 'admin'].includes(permission)) throw new Error('Human review fallback requires a reviewer with repository write access.');
        // A newer CHANGES_REQUESTED review invalidates the approval.
        if (reviews.some(r => r.user?.login === latestHuman.user.login && r.state === 'CHANGES_REQUESTED' && time(r.submitted_at) > time(latestHuman.submitted_at)))
          throw new Error('The human reviewer requested changes after their approval.');
      }
      let cursor;
      do {
        const result = await github.graphql(`query($owner:String!,$repo:String!,$number:Int!,$cursor:String) {
          repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
            reviewThreads(first:100,after:$cursor) { nodes { id isResolved comments(first:100) { nodes { body url } pageInfo { hasNextPage endCursor } } } pageInfo { hasNextPage endCursor } }
          } }
        }`, { ...repo, number, cursor });
        const connection = result.repository.pullRequest.reviewThreads;
        for (const thread of connection.nodes) {
          if (thread.isResolved) continue;
          let chunk = thread.comments;
          while (true) {
            const blocked = chunk.nodes.find(c => c.body.includes('⚠️ Needs human decision'));
            if (blocked) throw new Error(`Open review thread needs human decision: ${blocked.url}`);
            if (!chunk.pageInfo.hasNextPage) break;
            const more = await github.graphql(`query($id:ID!,$cursor:String!) { node(id:$id) { ... on PullRequestReviewThread { comments(first:100,after:$cursor) { nodes { body url } pageInfo { hasNextPage endCursor } } } } }`, { id: thread.id, cursor: chunk.pageInfo.endCursor });
            chunk = more.node.comments;
          }
        }
        cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : undefined;
      } while (cursor);
    };
    const gates = async () => {
      if (!force) await reviewGates();
      const result = await github.graphql(`query($owner:String!,$repo:String!,$number:Int!) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$number) { headRefOid baseRef { branchProtectionRule { requiresStatusChecks requiredStatusChecks { context app { databaseId } } } } } }
      }`, { ...repo, number });
      if (result.repository.pullRequest.headRefOid !== head) throw new Error('PR head changed while checking requirements.');
      const rules = await pages('GET /repos/{owner}/{repo}/rules/branches/{branch}', { branch: 'main' });
      const runs = await pages('GET /repos/{owner}/{repo}/actions/runs', { head_sha: head });
      let checks = await pages('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', { ref: head, filter: 'latest' });
      let statuses = await pages('GET /repos/{owner}/{repo}/commits/{ref}/statuses', { ref: head });
      // GitHub gives test-merge results precedence when they exist.
      if (pr.merge_commit_sha) {
        const mergeChecks = await pages('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', { ref: pr.merge_commit_sha, filter: 'latest' });
        const mergeStatuses = await pages('GET /repos/{owner}/{repo}/commits/{ref}/statuses', { ref: pr.merge_commit_sha });
        if (mergeChecks.length || mergeStatuses.length) { checks = mergeChecks; statuses = mergeStatuses; }
      }
      verifyChecks({ head, number, protection: result.repository.pullRequest.baseRef?.branchProtectionRule, rules, checks, statuses, runs });
      return runs;
    };
    await gates();
    process.env.STAGE_REVIEW = '✅ Cleared';
    process.env.STAGE_CHECKS = '✅ All required checks passed (staging-presence excluded)';
    await status('⏳ Preparing protected staging PR');
    // Discover the service's existing deployment workflow; do not rename or
    // replace its live CI/CD. Internal Apps uses ci-cd.yml, Java services may
    // use cicd.yml. Refuse ambiguous configurations.
    const available = [];
    for (const candidate of DEPLOY_WORKFLOWS) {
      try {
        const found = (await request('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}',
          {workflow_id:candidate})).data;
        const path = `.github/workflows/${candidate}`;
        if (found.state !== 'active' || (found.path && found.path !== path)) continue;
        // An active Actions record may outlive its file after a rename.
        await request('GET /repos/{owner}/{repo}/contents/{path}', {path, ref: 'main'});
        available.push(candidate);
      } catch (error) { if (error.status !== 404) throw error; }
    }
    if (available.length !== 1)
      throw new Error('Expected exactly one active staging CI/CD workflow (cicd.yml, ci-cd.yml, cicd.yaml, ci-cd.yaml); found: ' + available.join(', '));
    const workflowFile = available[0];
    await git.prepare(number, head);
    await assertCurrent();
    const firstPrefix = targetMap ? targetMap[selected[0]].tagPrefix : 'dev-v';
    published = targetMap ? await git.existingTarget(number, head, firstPrefix) : await git.existing(number, head);
    if (published && published.commit !== git.staging) {
      const previousRuns = await pages('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs', {
        workflow_id: workflowFile, branch: published.tag, event: 'workflow_dispatch', head_sha: published.commit,
      });
      const previous = newest(previousRuns.filter(r => r.head_sha === published.commit && r.head_branch === published.tag && r.event === 'workflow_dispatch'));
      if (previous && previous.status !== 'completed') throw new Error(`The earlier staging snapshot is still deploying: ${previous.html_url}. Wait for it to finish, then retry /deploy-staging.`);
      if (previous?.conclusion !== 'success') published = undefined;
    }
    const previouslyTagged = Boolean(published);
    if (!published) {
      const issue = pr.head.ref.match(/^(?:feature|bug|fix)\/(\d+)(?:\D|$)/i)?.[1] || pr.title?.match(/#(\d+)\b/)?.[1];
      published = await git.publish({ number, head, issue, workflowFile, tagPrefix:firstPrefix, versionFormat:targetMap?.[selected[0]]?.versionFormat, assertCurrent: async () => { await gates(); await assertCurrent(); }, status });
    }
    const { commit } = published;
    process.env.STAGE_PR = previouslyTagged ?
      '✅ Existing staging promotion verified (no new PR or merge)' :
      process.env.STAGING_PR_URL ?
        '✅ Staging PR auto-merged by authorized GitHub App after CI validation' :
        '✅ Commit already present on staging (no new PR needed)';
    const results = [];
    const selectedTags = [];
    for (const [index, target] of selected.entries()) {
      await assertCurrent();
      // A previously verified deployment remains valid when staging advances.
      // Only require the staging tip for new tag creation or dispatch.
      const tagInfo = index === 0 ? published :
        await git.tagPromoted({number, head, tagPrefix:targetMap[target].tagPrefix, versionFormat:targetMap[target].versionFormat, workflowFile, assertCurrent});
      if (tagInfo.commit !== commit) throw Error('Target tag does not match the verified staging snapshot.');
      const tag = tagInfo.tag;
      selectedTags.push(tag);
      process.env.STAGING_TAG = selectedTags.join(', ');
      process.env.STAGE_DEPLOY = '⏳ ' + target + ': locating deployment';
      await status('⏳ Preparing ' + target + ' staging deployment');
      const deployments = () => pages('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs',
        {workflow_id:workflowFile, branch:tag, event:'workflow_dispatch', head_sha:commit});
      let deployment = newest((await deployments()).filter(r =>
        r.head_sha === commit && r.head_branch === tag && r.event === 'workflow_dispatch'));
      const alreadySucceeded = deployment?.status === 'completed' && deployment.conclusion === 'success';
      if (deployment?.status !== 'completed' || deployment?.conclusion !== 'success') {
        if (!deployment || deployment.status === 'completed') {
          const previous = deployment?.id || 0;
          await git.assertStaging(commit);
          await assertCurrent();
          await request('POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
            {workflow_id:workflowFile, ref:tag});
          deployment = undefined;
          const foundDeadline = now() + 120000;
          do {
            deployment = newest((await deployments()).filter(r =>
              r.id > previous && r.head_sha === commit && r.head_branch === tag && r.event === 'workflow_dispatch'));
            if (!deployment) await sleep(5000);
          } while (!deployment && now() < foundDeadline);
          if (!deployment) {
            results.push({target, tag, state:'failed', detail:'Dispatch not found'});
            break;
          }
        }
        process.env.STAGING_RUN_URL = deployment.html_url;
        await status('⏳ Deploying ' + target + ' using ' + tag);
        const deadline = now() + 70 * 60 * 1000;
        while (deployment.status !== 'completed') {
          if (now() >= deadline) {
            results.push({target, tag, state:'failed', detail:'Deployment timed out',url:deployment.html_url});
            break;
          }
          await sleep(15000);
          deployment = (await request('GET /repos/{owner}/{repo}/actions/runs/{run_id}',{run_id:deployment.id})).data;
        }
        if (results.some(r => r.target === target && r.state === 'failed')) {
          process.env.STAGING_TARGET_RESULTS = results.map(r =>
            '❌ ' + r.target + ' — `' + r.tag + '`' +
            (r.url ? ' ([run](' + r.url + '))' : '')).join('\n');
          process.env.STAGE_DEPLOY = '⚠️ Deployment timed out for ' + target;
          await status('⚠️ Staging deployment timed out for ' + target);
          break;
        }
      }
      await assertCurrent();
      let verified = deployment.conclusion === 'success';
      if (verified && targetMap) {
        const jobs = await pages('GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs',
          {run_id:deployment.id, filter:'latest'});
        verified = jobs.some(j => j.name === targetMap[target].jobName &&
          j.status === 'completed' && j.conclusion === 'success');
      }
      results.push({target,tag,state:verified ? 'success' : 'failed',
        detail:verified ? 'success' : (deployment.conclusion === 'success' ?
          'Configured deployment job was skipped or did not succeed' : deployment.conclusion),
        url:deployment.html_url});
      process.env.STAGING_TARGET_RESULTS = results.map(r =>
        (r.state === 'success' ? '✅ ' : '❌ ') + r.target + ' — \`' + r.tag + '\`' +
        (r.url ? ' ([run](' + r.url + '))' : '')).join('\n');
      const completed = results.length === selected.length && results.every(r => r.state === 'success');
      process.env.STAGE_DEPLOY = completed ?
        '✅ ' + results.length + '/' + selected.length + ' staging targets deployed' :
        results.some(r => r.state !== 'success') ?
          '⚠️ ' + results.filter(r => r.state === 'success').length + '/' + selected.length + ' staging targets deployed' :
          '⏳ ' + results.length + '/' + selected.length + ' staging targets deployed';
      await status(results.every(r => r.state === 'success') ?
        (alreadySucceeded ? '⏳ Previously verified ' + target + ' deployment (no new tag or deployment)' : '⏳ ' + target + ' deployment succeeded; checking remaining targets') :
        '⚠️ Staging deployment failed for ' + target);
      if (!verified) break;
    }
    if (results.length !== selected.length || results.some(r => r.state !== 'success')) {
      throw Error('Deployment incomplete. Successful targets will not be redeployed on retry. ' +
        results.map(r => r.target + ': ' + (r.detail || r.state)).join('; '));
    }
    await assertCurrent();
    process.env.STAGE_DEPLOY = '✅ All selected staging targets deployed';
    await status('✅ Staging deployment succeeded for ' + selected.join(', ') + ' · ' + commit.slice(0,10));

    if (force) {
      // Label creation is only attempted after confirmed deployment success.
      // A 404 means this repo has not used the force-deployed label yet.
      try { await request('GET /repos/{owner}/{repo}/labels/{name}', { name: 'force-deployed' }); }
      catch (error) {
        if (error.status !== 404) throw error;
        try {
          await request('POST /repos/{owner}/{repo}/labels', {
            name: 'force-deployed', color: 'd93f0b', description: 'Staging deployed with Codex and human-decision gates overridden',
          });
        } catch (creationError) {
          if (creationError.status !== 422) throw creationError;
          // Another job may have created the label between GET and POST.
          await request('GET /repos/{owner}/{repo}/labels/{name}', { name: 'force-deployed' });
        }
      }
      await request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { issue_number: number, labels: ['force-deployed'] });
      await comment(`⚠️ Force-deployed by @${actor}: ${reason}, skipped: Codex review, human-decision threads`);
    }
    // Deployment is already confirmed. Follow-up check errors must not overwrite it.
    try {
      postDeployCheck = await refreshStagingCheck({ pages, request, head, number, sleep, now });
    } catch (error) {
      postDeployCheck = '⚠️ Staging-presence check refresh failed; rerun the check manually: ' + error.message;
      core.warning(postDeployCheck);
    }
    await status(stage);
  } catch (error) {
    const location = published ? `\n\nStaging tag: ${published.tag}, commit: ${published.commit}.` : '';
    await comment(`Staging deployment stopped: ${error.message}${location}`);
    core.setFailed(error.message);
  } finally {
    core.setOutput('reported', 'true');
  }
}

module.exports = { DEPLOY_WORKFLOWS, refreshStagingCheck, deploy, command, StagingGit, verifyCodex, verifyChecks, nextTag, hasCodexQuotaEvidence };
