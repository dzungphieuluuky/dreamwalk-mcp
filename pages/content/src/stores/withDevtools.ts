import type { StateCreator, StoreMutatorIdentifier } from 'zustand';
import { devtools, type DevtoolsOptions } from 'zustand/middleware';

export function isDevtoolsEnabled(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
}

export function withDevtools<
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
  U = T,
>(
  initializer: StateCreator<T, [...Mps, ['zustand/devtools', never]], Mcs, U>,
  devtoolsOptions?: DevtoolsOptions<T & {}>,
  enabled?: boolean,
): StateCreator<T, Mps, [['zustand/devtools', never], ...Mcs], U> {
  if (import.meta.env && import.meta.env.DEV && enabled !== false) {
    return devtools(initializer, devtoolsOptions);
  }
  return initializer as unknown as StateCreator<T, Mps, [['zustand/devtools', never], ...Mcs], U>;
}
