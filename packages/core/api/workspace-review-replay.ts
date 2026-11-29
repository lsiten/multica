/** Reuse one replacement for a read that lost its channel before receiving a reply. */
export class WorkspaceReviewReadAttempt<Peer extends { readonly ready: boolean; readonly canReconnect: boolean }> {
  private replaced = false;

  constructor(
    private peer: Peer | undefined,
    private readonly reconnect: () => Promise<Peer | undefined>,
  ) {}

  async read<Result>(read: (peer: Peer) => Promise<Result | undefined>): Promise<Result | undefined> {
    const previous = this.peer;
    if (!previous) return undefined;
    const result = await read(previous);
    if (result !== undefined || previous.ready || this.replaced) return result;
    if (!previous.canReconnect) throw new DOMException("The workspace review session changed", "AbortError");
    this.replaced = true;
    const replacement = await this.reconnect();
    if (!replacement || replacement === previous) return undefined;
    this.peer = replacement;
    return read(replacement);
  }
}
