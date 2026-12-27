/** Names the stored rows that a reader cannot read: each once in a run, by its id and without its content. */
export class DamagedRows {
  private readonly named = new Set<string>();

  constructor(private readonly message: string) {}

  name(id: string): void {
    if (this.named.has(id)) return;
    this.named.add(id);
    console.warn(this.message, id);
  }
}
