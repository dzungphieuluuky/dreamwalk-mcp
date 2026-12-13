// The browser owns timers and snapshots of DOM state. All waits use elapsed
// monotonic time. Negative return codes never authorize a click.
pub const RESET: f64 = -1.0;
pub const EXPIRED: f64 = -2.0;
pub const CANCELLED: f64 = -3.0;

#[no_mangle]
pub extern "C" fn submission(
    enabled: bool,
    interrupted: bool,
    busy: bool,
    complete: bool,
    ready: bool,
    quiet_remaining: f64,
    waiting_ms: f64,
    ready_ms: f64,
    delay_ms: f64,
) -> f64 {
    if !enabled || interrupted {
        return CANCELLED;
    }
    if busy || !complete {
        return RESET;
    }
    if !ready {
        return if waiting_ms >= 60_000.0 {
            EXPIRED
        } else {
            RESET
        };
    }
    if quiet_remaining > 0.0 {
        return quiet_remaining;
    }
    if !delay_ms.is_finite() || !ready_ms.is_finite() {
        return CANCELLED;
    }
    (delay_ms - ready_ms).max(0.0)
}

#[no_mangle]
pub extern "C" fn approve(
    trusted: bool,
    allowlisted: bool,
    read_only: bool,
    destructive: bool,
) -> bool {
    allowlisted || (trusted && read_only && !destructive)
}

#[no_mangle]
pub extern "C" fn auto_run(execute: bool, discovery: bool, meta: bool) -> bool {
    execute || (discovery && meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wait_and_recheck() {
        let poll = |busy, ready, elapsed| {
            submission(true, false, busy, true, ready, 0., elapsed, elapsed, 1000.)
        };
        assert_eq!(poll(true, true, 90000.), RESET);
        assert_eq!(poll(false, false, 60000.), EXPIRED);
        assert_eq!(poll(false, true, 999.), 1.);
        assert_eq!(poll(false, true, 1000.), 0.);
        assert_eq!(
            submission(true, true, false, true, true, 0., 0., 0., 0.),
            CANCELLED
        );
        assert_eq!(
            submission(true, false, false, false, true, 0., 0., 0., 0.),
            RESET
        );
        assert_eq!(
            submission(true, false, false, true, true, 200., 0., 0., 0.),
            200.
        );
    }
    #[test]
    fn authorization_is_explicit() {
        assert!(!approve(false, false, true, false));
        assert!(!approve(true, false, true, true));
        assert!(approve(true, false, true, false));
        assert!(approve(false, true, false, true));
        assert!(!auto_run(false, true, false));
        assert!(auto_run(false, true, true));
    }
}
