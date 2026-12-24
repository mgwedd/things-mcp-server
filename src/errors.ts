/** A write Things answered without changing anything, so its outcome is known. */
export class NothingChangedError extends Error {
  constructor(message: string) {
    super(`${message}. Nothing was changed.`);
    this.name = "NothingChangedError";
  }
}

/** What a client can do about a read that ran out of time. */
export const READ_TIMEOUT_ADVICE =
  "Nothing was read or changed. Things is probably busy, syncing or answering another app: try again in a minute, " +
  "with a smaller `limit` where the tool has one. If it keeps happening, check on the Mac that Things is open and " +
  "that no dialog or permission prompt is waiting (System Settings > Privacy & Security > Automation).";
