'use strict';

// Repository-owned target names are explicitly selected by the PR commenter.
// Never guess the affected runtime from changed source files.
function parseConfig(content) {
  const value = JSON.parse(content);
  if (!value || Array.isArray(value) || typeof value !== 'object' || !value.targets ||
      Array.isArray(value.targets) || typeof value.targets !== 'object') throw Error('Invalid staging deployment target configuration.');
  const entries = Object.entries(value.targets);
  if (!entries.length || entries.length > 12) throw Error('Configure between 1 and 12 staging deployment targets.');
  const targets = {};
  const prefixes = new Set();
  for (const [name, item] of entries) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || !item || typeof item !== 'object' ||
        !/^dev_[a-z][a-z0-9_-]*-$/.test(item.tagPrefix) ||
        typeof item.jobName !== 'string' || !item.jobName.trim() || item.jobName.length > 150 ||
        prefixes.has(item.tagPrefix))
      throw Error('Invalid or repeated staging target/tag prefix: ' + name);
    prefixes.add(item.tagPrefix);
    targets[name] = {tagPrefix:item.tagPrefix,jobName:item.jobName};
  }
  return targets;
}
function chooseTargets(command, targets) {
  const names = Object.keys(targets);
  const supplied = command.trim();
  if (!supplied) return names.length === 1 ? names : [];
  if (supplied === 'all') return names;
  const selection = supplied.split(',').map(x => x.trim());
  if (!selection.length || selection.some(x => !names.includes(x)) || new Set(selection).size !== selection.length)
    throw Error('Invalid deployment target selection. Choose: ' + names.join(', ') + ', or all.');
  return selection;
}
function promptTargets(author, targets) {
  const names = Object.keys(targets);
  return [
    '⚠️ Deployment target selection required',
    '@' + author + ', this repository has multiple staging deployment targets. No staging PR or tag has been created.',
    '',
    '**Copy one of these commands into a new PR comment:**',
    ...names.map(name => '- `/deploy-staging ' + name + '` — ' + name),
    '- `/deploy-staging ' + names.join(',') + '` — selected services',
    '- `/deploy-staging all` — all configured services'
  ].join('\n');
}
function nextTargetTag(prefix, tags) {
  if (!/^dev_[a-z][a-z0-9_-]*-$/.test(prefix)) throw Error('Invalid deployment tag prefix.');
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('^' + escaped + '(\\d+)\\.(\\d+)\\.(\\d+)$');
  const versions = tags.map(tag => pattern.exec(tag)).filter(Boolean)
    .map(match => match.slice(1).map(BigInt)).sort((a,b) => {
      for (let i = 0; i < 3; i++) if(a[i] !== b[i]) return a[i] > b[i] ? -1 : 1;
      return 0;
    });
  const [major,minor,patch] = versions[0] || [0n,0n,0n];
  const lastMatch = tags.map(tag => pattern.exec(tag)).filter(Boolean).sort((a,b) => {
    const av=a.slice(1).map(BigInt),bv=b.slice(1).map(BigInt);
    for(let i=0;i<3;i++)if(av[i]!==bv[i])return av[i]>bv[i]?-1:1;
    return 0;
  })[0];
  const patchText = String(patch+1n).padStart(lastMatch?.[3]?.length || 1,'0');
  return prefix + major + '.' + minor + '.' + patchText;
}
module.exports = {parseConfig, chooseTargets, promptTargets, nextTargetTag};
