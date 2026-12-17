type LeaveGuard = {
  leaving: () => boolean,
  beginUpdate: () => (() => void) | null,
  markRestarting: () => void,
  restarting: () => boolean,
};

function createLeaveGuard(isQuitting: () => boolean): LeaveGuard {
  let restarting = false;
  let updating = false;
  const leaving = () => isQuitting() || restarting || updating;
  return {
    leaving,
    beginUpdate() {
      if (leaving()) return null;
      updating = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        updating = false;
      };
    },
    markRestarting() {
      restarting = true;
    },
    restarting: () => restarting,
  };
}

export { createLeaveGuard };
export type { LeaveGuard };
