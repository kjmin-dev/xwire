// Framework-neutral projection of a core `ResourceState`. Each adapter ships its own copy.
import type { ResourceState } from '@zwire/core/resource';

/** What a resource currently holds. `data` keeps the last successful value while refreshing. */
export type ResourceSnapshot<T> =
  | {
      readonly status: 'pending';
      readonly data: undefined;
      readonly error: undefined;
      readonly pending: true;
    }
  | {
      readonly status: 'refreshing';
      readonly data: T;
      readonly error: undefined;
      readonly pending: true;
    }
  | {
      readonly status: 'ready';
      readonly data: T;
      readonly error: undefined;
      readonly pending: false;
    }
  | {
      readonly status: 'error';
      readonly data: T | undefined;
      readonly error: unknown;
      readonly pending: false;
    }
  | {
      readonly status: 'disposed';
      readonly data: undefined;
      readonly error: undefined;
      readonly pending: false;
    };

export function snapshot<T>(state: ResourceState<T>): ResourceSnapshot<T> {
  switch (state.status) {
    case 'pending':
      return { status: 'pending', data: undefined, error: undefined, pending: true };
    case 'refreshing':
      return { status: 'refreshing', data: state.value, error: undefined, pending: true };
    case 'ready':
      return { status: 'ready', data: state.value, error: undefined, pending: false };
    case 'error':
      return { status: 'error', data: state.value, error: state.error, pending: false };
    default:
      return { status: 'disposed', data: undefined, error: undefined, pending: false };
  }
}
