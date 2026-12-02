export function durationLabel(elapsedMs: number): string {
  return elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : `${elapsedMs}ms`
}

export function nonEmptyOutputOf(lines: readonly string[]): readonly string[] {
  return lines.filter((line) => line.trim() !== '')
}
