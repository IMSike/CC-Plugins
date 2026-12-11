// lib/package-json.mjs — rewrite a package.json the way it was written: indentation (first indented key; two spaces when
// none), line endings (CRLF when the file has any) and the final newline. Shared by set-specs, prune-overrides, dep-usage.
//
// formatOf(text)                -> { indent, eol, finalNewline }
// stringifyPackageJson(json, f) -> the text to write
export const formatOf = text => ({
  indent: (/^([ \t]+)"/m.exec(text) || [, '  '])[1],
  eol: text.includes('\r\n') ? '\r\n' : '\n',
  finalNewline: /\r?\n$/.test(text),
});

export const stringifyPackageJson = (json, { indent = '  ', eol = '\n', finalNewline = true } = {}) =>
  JSON.stringify(json, null, indent).replace(/\n/g, eol) + (finalNewline ? eol : '');
