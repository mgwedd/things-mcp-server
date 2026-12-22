/** A write Things answered without changing anything, so its outcome is known. */
export class NothingChangedError extends Error {
  constructor(message: string) {
    super(`${message}. Nothing was changed.`);
    this.name = "NothingChangedError";
  }
}
