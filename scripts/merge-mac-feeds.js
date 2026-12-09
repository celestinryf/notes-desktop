'use strict';
const fs = require('fs');

function filesBlock(yml) {
  const lines = yml.replace(/\r\n/g, '\n').split('\n');
  const start = lines.indexOf('files:');
  if (start < 0) throw new Error('the feed has no files: list');
  let end = start + 1;
  while (end < lines.length && /^\s/.test(lines[end])) end += 1;
  return { lines, start, end };
}

function versionOf(yml) {
  const m = /^version: (.+)$/m.exec(yml);
  if (!m) throw new Error('the feed has no version');
  return m[1].trim();
}

function mergeMacFeeds(primary, ...others) {
  const version = versionOf(primary);
  const base = filesBlock(primary);
  const extra = [];
  for (const other of others) {
    if (versionOf(other) !== version) throw new Error('the feeds are for different versions: ' + version + ' and ' + versionOf(other));
    const block = filesBlock(other);
    extra.push(...block.lines.slice(block.start + 1, block.end));
  }
  return base.lines.slice(0, base.end).concat(extra, base.lines.slice(base.end)).join('\n');
}

if (require.main === module) {
  const [out, ...inputs] = process.argv.slice(2);
  if (!out || inputs.length < 2) { console.error('usage: merge-mac-feeds.js <out.yml> <primary.yml> <other.yml>...'); process.exitCode = 2; }
  else fs.writeFileSync(out, mergeMacFeeds(...inputs.map((f) => fs.readFileSync(f, 'utf8'))));
}

module.exports = { mergeMacFeeds };
