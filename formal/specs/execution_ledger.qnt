// -*- mode: Quint; -*-
module execution_ledger {
  type CallerState = Idle | CheckedExact | Dispatched | Settled | Denied
  type LedgerStatus = None | Claimed | DispatchedL | Succeeded | FailedBeforeDispatch | Unknown

  var c1: CallerState
  var c2: CallerState
  var c1ReadOnly: bool
  var ledger: LedgerStatus
  var dispatchCount: int

  action init = all {
    c1' = Idle,
    c2' = Idle,
    c1ReadOnly' = false,
    ledger' = None,
    dispatchCount' = 0,
  }

  action startCheck(who: str, readOnly: bool): bool = all {
    ledger != Succeeded,
    ledger != Unknown,
    ledger != DispatchedL,
    ledger != Claimed,
    if (who == "c1") all {
      c1 == Idle,
      c1' = CheckedExact,
      c2' = c2,
      c1ReadOnly' = readOnly,
    } else all {
      c2 == Idle,
      c2' = CheckedExact,
      c1' = c1,
      c1ReadOnly' = c1ReadOnly,
    },
    ledger' = ledger,
    dispatchCount' = dispatchCount,
  }

  action atomicClaimAndDispatch(who: str): bool = {
    val canClaim = not(Set(Claimed, DispatchedL, Succeeded, Unknown).contains(ledger))
    if (who == "c1") all {
      c1 == CheckedExact,
      if (canClaim) all {
        c1' = Dispatched,
        ledger' = DispatchedL,
        dispatchCount' = dispatchCount + 1,
      } else all {
        c1' = Denied,
        ledger' = ledger,
        dispatchCount' = dispatchCount,
      },
      c2' = c2,
      c1ReadOnly' = c1ReadOnly,
    } else all {
      c2 == CheckedExact,
      if (canClaim) all {
        c2' = Dispatched,
        ledger' = DispatchedL,
        dispatchCount' = dispatchCount + 1,
      } else all {
        c2' = Denied,
        ledger' = ledger,
        dispatchCount' = dispatchCount,
      },
      c1' = c1,
      c1ReadOnly' = c1ReadOnly,
    }
  }

  action settle(who: str): bool = all {
    if (who == "c1") all { c1 == Dispatched, c1' = Settled, c2' = c2 }
    else all { c2 == Dispatched, c2' = Settled, c1' = c1 },
    ledger == DispatchedL,
    ledger' = Succeeded,
    dispatchCount' = dispatchCount,
    c1ReadOnly' = c1ReadOnly,
  }

  action workerRestart = all {
    ledger' = if (ledger == Claimed) FailedBeforeDispatch
              else if (ledger == DispatchedL) Unknown
              else ledger,
    c1' = c1,
    c2' = c2,
    c1ReadOnly' = c1ReadOnly,
    dispatchCount' = dispatchCount,
  }

  action markUnknownLate = all {
    ledger' = if (Set(Succeeded, FailedBeforeDispatch).contains(ledger)) ledger else Unknown,
    c1' = c1,
    c2' = c2,
    c1ReadOnly' = c1ReadOnly,
    dispatchCount' = dispatchCount,
  }

  action step = any {
    startCheck("c1", false),
    startCheck("c1", true),
    startCheck("c2", false),
    atomicClaimAndDispatch("c1"),
    atomicClaimAndDispatch("c2"),
    settle("c1"),
    settle("c2"),
    workerRestart,
    markUnknownLate,
  }

  val NoDoubleDispatch = dispatchCount <= 1
  val SettledNeverDowngraded = not(ledger == Unknown and (c1 == Settled or c2 == Settled))
}
