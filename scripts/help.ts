// `--help` for the command line scripts: prints the leading comment block of the script file, which holds the
// usage lines. Returns true when help was asked for and printed, so the caller skips its normal run.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The first block of `//` comment lines in the file, which may follow the imports. */
export function headerHelp(source: string): string {
  const all = source.split('\n');
  const start = all.findIndex((line) => line.startsWith('//'));
  if (start < 0) return '';
  const lines: string[] = [];
  for (const line of all.slice(start)) {
    if (!line.startsWith('//')) break;
    lines.push(line.replace(/^\/\/ ?/, ''));
  }
  return lines.join('\n').trimEnd();
}

export function printHelpIfAsked(argv: readonly string[], moduleUrl: string, write: (text: string) => void = (text) => console.log(text)): boolean {
  if (!argv.includes('--help') && !argv.includes('-h')) return false;
  write(headerHelp(readFileSync(fileURLToPath(moduleUrl), 'utf8')));
  return true;
}
