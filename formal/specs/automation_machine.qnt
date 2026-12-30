// -*- mode: Quint; -*-
module automation_machine {
  type TurnStatus = TurnNone | TurnActive | TurnCancelled | TurnCompleted
  type CallStatus = CallNone | CallDetected | CallSkipped | CallProcessed | CallCancelled

  var turnStatus: TurnStatus
  var callStatus: CallStatus
  var attachmentActive: bool
  var slotHeldByTimeout: bool

  action init = all {
    turnStatus' = TurnNone,
    callStatus' = CallNone,
    attachmentActive' = false,
    slotHeldByTimeout' = false,
  }

  action beginTurn = all {
    turnStatus' = TurnActive,
    callStatus' = CallDetected,
    attachmentActive' = attachmentActive,
    slotHeldByTimeout' = slotHeldByTimeout,
  }

  action skipCall = all {
    turnStatus == TurnActive,
    callStatus == CallDetected,
    callStatus' = CallSkipped,
    turnStatus' = turnStatus,
    attachmentActive' = attachmentActive,
    slotHeldByTimeout' = slotHeldByTimeout,
  }

  action reopenSkippedCall = all {
    turnStatus == TurnActive,
    callStatus == CallSkipped,
    callStatus' = CallDetected,
    turnStatus' = turnStatus,
    attachmentActive' = attachmentActive,
    slotHeldByTimeout' = slotHeldByTimeout,
  }

  action cancelTurn = all {
    turnStatus == TurnActive,
    turnStatus' = TurnCancelled,
    callStatus' = if (callStatus == CallProcessed) CallProcessed else CallCancelled,
    attachmentActive' = attachmentActive,
    slotHeldByTimeout' = slotHeldByTimeout,
  }

  action startAttachment = all {
    turnStatus == TurnActive,
    not(attachmentActive),
    not(slotHeldByTimeout),
    attachmentActive' = true,
    slotHeldByTimeout' = slotHeldByTimeout,
    turnStatus' = turnStatus,
    callStatus' = callStatus,
  }

  action timeoutAttachment = all {
    attachmentActive,
    slotHeldByTimeout' = true,
    attachmentActive' = attachmentActive,
    turnStatus' = turnStatus,
    callStatus' = callStatus,
  }

  action finishAttachment = all {
    attachmentActive,
    attachmentActive' = false,
    slotHeldByTimeout' = false,
    turnStatus' = turnStatus,
    callStatus' = callStatus,
  }

  action reset = all {
    turnStatus' = TurnNone,
    callStatus' = CallNone,
    // Slot stays held across reset() until the unsettled DOM attachment settles.
    attachmentActive' = attachmentActive,
    slotHeldByTimeout' = slotHeldByTimeout,
  }

  action step = any {
    beginTurn,
    skipCall,
    reopenSkippedCall,
    cancelTurn,
    startAttachment,
    timeoutAttachment,
    finishAttachment,
    reset,
  }

  val TerminalTurnHasNoPendingCall = not(turnStatus == TurnCancelled and callStatus == CallDetected)
  val SlotHeldImpliesAttachmentActive = slotHeldByTimeout implies attachmentActive
}
