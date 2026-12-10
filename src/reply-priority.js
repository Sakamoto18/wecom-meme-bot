import { AsyncLocalStorage } from 'node:async_hooks';

// Protocol-addressed requests own the foreground lease for the whole handler,
// including gaps between model calls. Detached work loses the lease on return.
const context = new AsyncLocalStorage();
let activeReplies = 0;
const idleWaiters = new Set();
export const replyPriorityState = () => ({ activeReplies, waitingBackground: idleWaiters.size });
export const currentReplyPriority = () => context.getStore()?.active && context.getStore().foreground
  ? 'foreground' : 'background';
export const runInBackground = task => context.run(undefined, task);

export async function withReplyPriority(foreground, task) {
  const lease = { active: true, foreground };
  if (foreground) activeReplies++;
  try { return await context.run(lease, task); }
  finally {
    lease.active = false;
    if (foreground && --activeReplies === 0) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  }
}

export async function waitForReplyPriority() {
  // Observations may hold the same group's lock as a waiting direct request.
  // Let that handler finish; only independent/detached jobs wait here.
  while (!context.getStore()?.active && activeReplies > 0) {
    await new Promise(resolve => idleWaiters.add(resolve));
  }
}
