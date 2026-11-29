import { z } from "zod";

export const workspaceGitGrantSchema = z.string().regex(/^[a-f0-9]{80}$/);
const replySchema = z.object({ git_grant: workspaceGitGrantSchema.optional() });
const MAX_GRANTS = 192;

export class WorkspacePeerGitGrants {
  private readonly tokens = new Map<string, string>();

  read(scope: string, subject: readonly string[]) {
    const key = JSON.stringify([scope, subject]);
    const token = this.tokens.get(key);
    if (token && Number.parseInt(token.slice(0, 16), 16) > Date.now() / 1000) return token;
    this.tokens.delete(key);
    return undefined;
  }

  remember(scope: string, subject: readonly string[], raw: unknown) {
    const token = replySchema.safeParse(raw).data?.git_grant;
    if (!token || !subject[1]) return;
    const key = JSON.stringify([scope, subject]);
    this.tokens.delete(key);
    if (this.tokens.size >= MAX_GRANTS) {
      const oldest = this.tokens.keys().next();
      if (!oldest.done) this.tokens.delete(oldest.value);
    }
    this.tokens.set(key, token);
  }

  clear() { this.tokens.clear(); }
}
