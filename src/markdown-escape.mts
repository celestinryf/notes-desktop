function escapeInline(text: string) {
  return text.replace(/[\\`*_[\]<>|~&]/g, '\\$&').replace(/(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu, '_');
}

function escapeLineStart(line: string) {
  return line
    .replace(/^(\s*)([#>+=-])/, '$1\\$2')
    .replace(/^(\s*)(\d+)([.)])/, '$1$2\\$3')
    .replace(/^[ \t]+/, (m: string) => '&nbsp;'.repeat(m.replace(/\t/g, '    ').length));
}

function escapeMarkdownLine(line: string) {
  return escapeLineStart(escapeInline(line));
}

const longestBacktickRun = (text: string) => (text.match(/`+/g) || []).reduce((longest, run) => Math.max(longest, run.length), 0);

function fence(text: string, lang: string) {
  const f = '`'.repeat(Math.max(2, longestBacktickRun(String(text))) + 1);
  return f + (lang || '') + '\n' + String(text).replace(/\n$/, '') + '\n' + f + '\n';
}

function codeSpan(text: string) {
  const ticks = '`'.repeat(longestBacktickRun(text) + 1);
  const pad = /^`|`$/.test(text) ? ' ' : '';
  return ticks + pad + text + pad + ticks;
}

export { escapeInline, escapeLineStart, escapeMarkdownLine, fence, codeSpan };
