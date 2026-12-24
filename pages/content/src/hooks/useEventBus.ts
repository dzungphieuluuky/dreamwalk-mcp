import { useEffect, useRef, useCallback, useState } from 'react';
import { eventBus } from '../events/event-bus';
import type { EventMap, EventCallback } from '../events/event-types';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('UseEventBus');

export function useEventListener<K extends keyof EventMap>(
  event: K,
  callback: EventCallback<EventMap[K]>,
  deps: React.DependencyList = [],
) {
  const ref = useRef(callback);
  useEffect(() => {
    ref.current = callback;
  }, deps);
  useEffect(
    () =>
      eventBus.on(event, (data: EventMap[K]) => {
        try {
          ref.current(data);
        } catch (e) {
          logger.error(`Error in event listener for ${String(event)}:`, e);
        }
      }),
    [event],
  );
}

export function useEventEmitter() {
  return useCallback(<K extends keyof EventMap>(event: K, data: EventMap[K]) => {
    try {
      eventBus.emit(event, data);
    } catch (e) {
      logger.error(`Error emitting event ${String(event)}:`, e);
    }
  }, []);
}

export function useEventOnce<K extends keyof EventMap>(
  event: K,
  callback: EventCallback<EventMap[K]>,
  deps: React.DependencyList = [],
) {
  const ref = useRef(callback);
  const fired = useRef(false);
  useEffect(() => {
    ref.current = callback;
    fired.current = false;
  }, deps);
  useEffect(() => {
    if (fired.current) return;
    return eventBus.once(event, (data: EventMap[K]) => {
      if (fired.current) return;
      fired.current = true;
      try {
        ref.current(data);
      } catch (e) {
        logger.error(`Error in once listener for ${String(event)}:`, e);
      }
    });
  }, [event]);
}

export function useEventSync<T, K extends keyof EventMap>(
  event: K,
  initialValue: T,
  extractor: (eventData: EventMap[K]) => T,
): T {
  const [value, setValue] = useState<T>(initialValue);
  useEventListener(event, data => {
    try {
      setValue(extractor(data));
    } catch (e) {
      logger.error(`Error extracting value from event ${String(event)}:`, e);
    }
  });
  return value;
}

export function useConditionalEventListener<K extends keyof EventMap>(
  event: K,
  callback: EventCallback<EventMap[K]>,
  condition: boolean,
  deps: React.DependencyList = [],
) {
  const ref = useRef(callback);
  useEffect(() => {
    ref.current = callback;
  }, deps);
  useEffect(() => {
    if (!condition) return;
    return eventBus.on(event, (data: EventMap[K]) => {
      try {
        ref.current(data);
      } catch (e) {
        logger.error(`Error in conditional listener for ${String(event)}:`, e);
      }
    });
  }, [event, condition]);
}

export function useMultipleEventListeners(
  eventCallbacks: Partial<{ [K in keyof EventMap]: EventCallback<EventMap[K]> }>,
  deps: React.DependencyList = [],
) {
  const ref = useRef(eventCallbacks);
  useEffect(() => {
    ref.current = eventCallbacks;
  }, deps);
  useEffect(() => {
    const unsubs = Object.entries(ref.current).flatMap(([event, cb]) => {
      if (!cb) return [];
      const name = event as keyof EventMap;
      const typed = cb as EventCallback<EventMap[keyof EventMap]>;
      return [
        eventBus.on(name, (data: EventMap[keyof EventMap]) => {
          try {
            typed(data);
          } catch (e) {
            logger.error(`Error in listener for ${String(name)}:`, e);
          }
        }),
      ];
    });
    return () => unsubs.forEach(u => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps]);
}
