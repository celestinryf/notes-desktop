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

function fence(text: string, lang: string) {
  const longest = Math.max(2, ...(String(text).match(/`+/g) || []).map((m) => m.length));
  const f = '`'.repeat(longest + 1);
  return f + (lang || '') + '\n' + String(text).replace(/\n$/, '') + '\n' + f + '\n';
}

function codeSpan(text: string) {
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map((m) => m.length));
  const ticks = '`'.repeat(longest + 1);
  const pad = /^`|`$/.test(text) ? ' ' : '';
  return ticks + pad + text + pad + ticks;
}

export { escapeInline, escapeLineStart, escapeMarkdownLine, fence, codeSpan };
