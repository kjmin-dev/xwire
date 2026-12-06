export class NotReady extends Error {
  readonly promise?: PromiseLike<unknown>;

  constructor(promise?: PromiseLike<unknown>, message = 'Not ready') {
    super(message);
    this.name = 'NotReady';
    if (promise !== undefined) this.promise = promise;
  }
}

export function isNotReady(err: unknown): err is NotReady {
  return err instanceof NotReady;
}
