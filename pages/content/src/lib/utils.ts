import { type ClassValue, clsx } from 'clsx';

/**
 * Combines multiple class names using clsx.
 */
export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}
