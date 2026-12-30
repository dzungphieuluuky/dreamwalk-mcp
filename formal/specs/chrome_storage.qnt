// -*- mode: Quint; -*-
module chrome_storage {
  // Values: 0 = empty, 1 = tabA, 2 = tabB
  var disk: int
  var memA: int
  var pendingA: bool
  var timerA: bool
  var failedA: bool
  var needsReconcile: bool
  var extArrivedWhileFailed: bool

  action init = all {
    disk' = 0,
    memA' = 0,
    pendingA' = false,
    timerA' = false,
    failedA' = false,
    needsReconcile' = false,
    extArrivedWhileFailed' = false,
  }

  action tabASet = all {
    memA' = 1,
    pendingA' = true,
    timerA' = true,
    failedA' = false,
    needsReconcile' = false,
    extArrivedWhileFailed' = false,
    disk' = disk,
  }

  action tabBWrite = all {
    disk' = 2,
    if (not(pendingA) or (failedA and not(timerA))) all {
      memA' = 2,
      pendingA' = false,
      timerA' = false,
      failedA' = false,
      needsReconcile' = false,
      extArrivedWhileFailed' = false,
    } else all {
      // Active debounce window: external change deferred to post-flush reconcile.
      memA' = memA,
      pendingA' = pendingA,
      timerA' = timerA,
      failedA' = failedA,
      needsReconcile' = true,
      extArrivedWhileFailed' = extArrivedWhileFailed,
    },
  }

  action flushSuccess = all {
    pendingA,
    timerA,
    disk' = memA,
    pendingA' = false,
    timerA' = false,
    failedA' = false,
    memA' = memA,
    needsReconcile' = false,
    extArrivedWhileFailed' = false,
  }

  action flushFail = all {
    pendingA,
    timerA,
    failedA' = true,
    timerA' = false,
    pendingA' = true,
    disk' = disk,
    memA' = memA,
    needsReconcile' = needsReconcile,
    extArrivedWhileFailed' = extArrivedWhileFailed,
  }

  action reconcilePostFlush = all {
    not(pendingA),
    not(timerA),
    memA' = disk,
    disk' = disk,
    pendingA' = false,
    timerA' = false,
    failedA' = false,
    needsReconcile' = false,
    extArrivedWhileFailed' = false,
  }

  action step = any {
    tabASet,
    tabBWrite,
    flushSuccess,
    flushFail,
    reconcilePostFlush,
  }

  // An external write arriving AFTER a flush failed (failedA && !timerA) must always be adopted.
  val NoPermanentDeafness = not(extArrivedWhileFailed)
  // Once flushed & reconciled, Tab A always matches disk.
  val PostFlushConvergence = (not(pendingA) and not(timerA) and not(needsReconcile)) implies (memA == disk)
}
