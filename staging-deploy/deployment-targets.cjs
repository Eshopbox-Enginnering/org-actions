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
        !/^dev(?:_[a-z][a-z0-9_-]*)?-$/.test(item.tagPrefix) ||
        !['v3','plain3','v2'].includes(item.versionFormat || 'plain3') ||
        typeof item.jobName !== 'string' || !item.jobName.trim() || item.jobName.length > 150 ||
        prefixes.has(item.tagPrefix))
      throw Error('Invalid or repeated staging target/tag prefix: ' + name);
    prefixes.add(item.tagPrefix);
    targets[name] = {tagPrefix:item.tagPrefix,jobName:item.jobName,versionFormat:item.versionFormat || 'plain3'};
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
function nextTargetTag(prefix, tags, format = 'plain3') {
  if (!/^dev(?:_[a-z][a-z0-9_-]*)?-$/.test(prefix) ||
      !['v3','plain3','v2'].includes(format)) throw Error('Invalid deployment tag prefix or version format.');
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('^' + escaped +
    (format === 'v2' ? 'v(\\d+)\\.(\\d+)$' :
      format === 'v3' ? 'v(\\d+)\\.(\\d+)\\.(\\d+)$' :
        '(\\d+)\\.(\\d+)\\.(\\d+)$'));
  const matches = tags.map(tag => pattern.exec(tag)).filter(Boolean)
    .sort((a,b) => {
      for(let i=1;i<a.length;i++) {
        const av=BigInt(a[i]),bv=BigInt(b[i]);
        if(av!==bv)return av>bv?-1:1;
      }
      return 0;
    });
  const latest = matches[0];
  const digits = latest ? latest.slice(1).map(BigInt) :
    (format === 'v2' ? [0n,0n] : [0n,0n,0n]);
  digits[digits.length-1] += 1n;
  const patchWidth = latest?.[latest.length-1]?.length || 1;
  const version = digits.map((n,i)=> i === digits.length-1 ?
    String(n).padStart(patchWidth,'0') : String(n)).join('.');
  return prefix + (format === 'plain3' ? '' : 'v') + version;
}
module.exports = {parseConfig, chooseTargets, promptTargets, nextTargetTag};
