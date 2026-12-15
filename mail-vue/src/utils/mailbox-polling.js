import {onActivated, onDeactivated, onMounted, onBeforeUnmount, watch} from 'vue';

// Preserve the existing seconds-based setting without adding a runtime binding.
export function createMailboxPoller(getSeconds, refresh, clock = window) {
  let active = false;
  let running = false;
  let timer;
  const clear = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  };
  const sync = () => {
    clear();
    const seconds = Number(getSeconds());
    if (!active || running || !Number.isFinite(seconds) || seconds < 2) return;
    timer = clock.setTimeout(async () => {
      timer = undefined;
      running = true;
      try {
        await refresh();
      } finally {
        running = false;
        sync();
      }
    }, seconds * 1000);
  };
  return {
    start() { if (!active) { active = true; sync(); } },
    stop() { active = false; clear(); },
    sync,
  };
}

export function useMailboxPolling(getSeconds, refresh) {
  const poll = createMailboxPoller(getSeconds, refresh);
  onMounted(poll.start);
  onActivated(poll.start);
  onDeactivated(poll.stop);
  onBeforeUnmount(poll.stop);
  watch(getSeconds, poll.sync);
}
