// Synthetic TypeScript text for the probe: a few hundred lines, and a mutation that changes, inserts and removes lines.
export const TS_SAMPLE = Array.from({ length: 150 }, (_, index) => `export function f${index}(a: number, b: string): string {\n  const value = a * ${index} + b.length;\n  // line comment ${index}\n  return \`\${b}:\${value}\`;\n}\n`).join('\n');

export function mutate(text: string, changes: number): string {
  const lines = text.split('\n');
  const step = Math.floor(lines.length / (changes + 1));
  for (let index = 1; index <= changes; index += 1) {
    const at = index * step;
    if (index % 3 === 0) lines.splice(at, 1);
    else if (index % 3 === 1) lines.splice(at, 0, `  // inserted ${index}`);
    else lines[at] = `${lines[at] ?? ''} // changed`;
  }
  return lines.join('\n');
}
