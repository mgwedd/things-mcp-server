/**
 * Owner approval for tools whose policy decision is "confirm" (D-017).
 *
 * The server shows a dialog on the Mac, through osascript's own
 * `display dialog`, and runs the tool only when the owner clicks Allow. Deny,
 * closing the dialog, or no answer within CONFIRM_TIMEOUT_S all count as no.
 * The agent cannot answer it: the dialog lives in the owner's login session,
 * not in the MCP conversation.
 *
 * osascript shows the dialog itself where it can, and otherwise asks Things
 * to show it (see confirmDialogScript), so no new permission is needed. It
 * does need someone at the Mac: with the screen locked or the owner away,
 * every confirm tool is refused, which is the safe direction to fail.
 */

import { escapeAppleScript, runScript } from "./applescript.js";

/** Short enough that the tool still fits in the relay's 60 s request timeout. */
export const CONFIRM_TIMEOUT_S = 25;

/** Longest summary the dialog shows; the rest is cut. */
export const SUMMARY_MAX = 600;

export interface ConfirmRequest {
  tool: string;
  /** What the call will do, in plain words, for the owner to read. */
  summary: string;
}

export type Confirmer = (req: ConfirmRequest) => Promise<boolean>;

/** Printed by the dialog script when the owner clicked Allow. */
const ALLOWED = "ALLOWED";

/**
 * Control characters would break the dialog text or the script; the summary
 * is the owner's own data shown only to them, so nothing else is removed.
 */
function cleanSummary(summary: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = summary.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ");
  return flat.length > SUMMARY_MAX ? `${flat.slice(0, SUMMARY_MAX)}...` : flat;
}

/**
 * The dialog script. Deny is both the default and the cancel button, so
 * Return, Escape and closing the dialog all refuse.
 *
 * osascript started from a LaunchAgent can be refused user interaction
 * (error -1713). Then the same dialog is asked of Things, which runs in the
 * owner's session and which this server already has Automation permission
 * for. Any other error, Deny (-128) included, is a no.
 */
export function confirmDialogScript(req: ConfirmRequest, timeoutS = CONFIRM_TIMEOUT_S): string {
  const lines = [`Claude wants to run ${req.tool}.`, "", ...cleanSummary(req.summary).split("\n")];
  const literal = lines.map((l) => `"${escapeAppleScript(l)}"`).join(" & linefeed & ");
  const dialog =
    `display dialog (${literal}) with title "Things MCP" buttons {"Deny", "Allow"} ` +
    `default button "Deny" cancel button "Deny" with icon caution giving up after ${Math.max(1, Math.floor(timeoutS))}`;
  return `try
  set r to ${dialog}
on error number errNum
  if errNum is not -1713 then return "DENIED"
  try
    tell application "Things3"
      activate
      set r to ${dialog}
    end tell
  on error
    return "DENIED"
  end try
end try
if gave up of r then return "TIMEOUT"
if button returned of r is "Allow" then return "${ALLOWED}"
return "DENIED"
`;
}

export const dialogConfirmer: Confirmer = async (req) => {
  try {
    const out = await runScript(confirmDialogScript(req), { timeoutMs: (CONFIRM_TIMEOUT_S + 5) * 1000 });
    return out.trim() === ALLOWED;
  } catch {
    return false;
  }
};
