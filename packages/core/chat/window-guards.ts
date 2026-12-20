// Closing a floating chat can bypass the router entirely.
const guards = new Set<() => boolean>();

export function registerChatWindowGuard(guard: () => boolean) {
  guards.add(guard);
  return () => { guards.delete(guard); };
}

export function mayCloseChatWindow() {
  return [...guards].every((guard) => guard());
}
