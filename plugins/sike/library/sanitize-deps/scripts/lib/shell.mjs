// lib/shell.mjs — quoting for the `bash -c` command lines the scripts build (Git Bash on Windows included).

// one single-quoted bash word: nothing inside is expanded
export const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
