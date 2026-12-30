// -*- mode: Quint; -*-
module session_lifecycle {
  var nextEpoch: int
  var activeEpoch: int
  var inFlightEpoch: int
  var hasTransport: bool
  var isConnectedFlag: bool
  var disconnecting: bool

  action init = all {
    nextEpoch' = 0,
    activeEpoch' = 0,
    inFlightEpoch' = 0,
    hasTransport' = false,
    isConnectedFlag' = false,
    disconnecting' = false,
  }

  action startConnect = all {
    inFlightEpoch == 0,
    not(disconnecting),
    nextEpoch' = nextEpoch + 1,
    activeEpoch' = nextEpoch + 1,
    inFlightEpoch' = nextEpoch + 1,
    hasTransport' = true,
    isConnectedFlag' = false,
    disconnecting' = false,
  }

  // Fixed performConnection verifies epoch matches activeEpoch and !disconnecting before setting connected.
  action finishConnect = all {
    inFlightEpoch > 0,
    if (inFlightEpoch == activeEpoch and hasTransport and not(disconnecting)) all {
      isConnectedFlag' = true,
      hasTransport' = hasTransport,
    } else all {
      isConnectedFlag' = isConnectedFlag,
      hasTransport' = hasTransport,
    },
    inFlightEpoch' = 0,
    nextEpoch' = nextEpoch,
    activeEpoch' = activeEpoch,
    disconnecting' = disconnecting,
  }

  action disconnect = all {
    hasTransport or isConnectedFlag or inFlightEpoch > 0,
    nextEpoch' = nextEpoch + 1,
    activeEpoch' = nextEpoch + 1,
    hasTransport' = false,
    isConnectedFlag' = false,
    disconnecting' = false,
    inFlightEpoch' = inFlightEpoch,
  }

  action step = any {
    startConnect,
    finishConnect,
    disconnect,
  }

  val ConnectedFlagMatchesTransport = isConnectedFlag implies hasTransport
}
