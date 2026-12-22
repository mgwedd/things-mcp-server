/** One timestamped line on stderr, which the LaunchAgent writes to its log. */
export function logLine(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);
}
