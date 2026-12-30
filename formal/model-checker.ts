export interface ExplorationResult<Action> {
  statesExplored: number;
  transitionsExplored: number;
  truncated: boolean;
  violation?: {
    invariant: string;
    stateEncoded: string;
    trace: Action[];
  };
}

export interface InvariantSpec<State> {
  name: string;
  check: (state: State) => boolean;
}

export interface ModelSpec<State, Action> {
  init: State;
  actions: (state: State) => Action[];
  step: (state: State, action: Action) => State;
  encode: (state: State) => string;
  invariants: InvariantSpec<State>[];
  maxStates?: number;
}

/**
 * Exhaustive BFS finite-state model checker.
 * Explores every reachable state up to `maxStates` and returns the shortest
 * counterexample trace for the first violated invariant.
 */
export function exploreStateSpace<State, Action>(spec: ModelSpec<State, Action>): ExplorationResult<Action> {
  const maxStates = spec.maxStates ?? 100_000;
  const initKey = spec.encode(spec.init);
  const visited = new Set<string>([initKey]);
  const queue: Array<{ state: State; trace: Action[] }> = [{ state: spec.init, trace: [] }];
  let transitionsExplored = 0;

  const checkAll = (state: State, encoded: string, trace: Action[]) => {
    for (const inv of spec.invariants) {
      if (!inv.check(state)) {
        return { invariant: inv.name, stateEncoded: encoded, trace };
      }
    }
    return undefined;
  };

  const initViolation = checkAll(spec.init, initKey, []);
  if (initViolation) {
    return { statesExplored: 1, transitionsExplored: 0, truncated: false, violation: initViolation };
  }

  let head = 0;
  while (head < queue.length) {
    const { state, trace } = queue[head++]!;
    for (const action of spec.actions(state)) {
      transitionsExplored++;
      const next = spec.step(state, action);
      const encoded = spec.encode(next);
      if (visited.has(encoded)) continue;
      const nextTrace = [...trace, action];
      const violation = checkAll(next, encoded, nextTrace);
      if (violation) {
        return {
          statesExplored: visited.size + 1,
          transitionsExplored,
          truncated: false,
          violation,
        };
      }
      if (visited.size >= maxStates) {
        return { statesExplored: visited.size, transitionsExplored, truncated: true };
      }
      visited.add(encoded);
      queue.push({ state: next, trace: nextTrace });
    }
  }

  return { statesExplored: visited.size, transitionsExplored, truncated: false };
}
