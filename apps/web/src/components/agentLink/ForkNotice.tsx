import { T, Var } from "gt-react";

import { FORKED_FROM, FORKED_FROM_OWNER } from "./forkedFrom";

/** The app of somebody's agent is a fork of T3 Code and has to say so: see TRADEMARK.md. */
export function ForkNotice() {
  // The owner's name ends in the full stop.
  return (
    <T>
      An unofficial fork based on the <Var>{FORKED_FROM}</Var> source code. Not affiliated with,
      endorsed by, or maintained by <Var>{FORKED_FROM_OWNER}</Var>
    </T>
  );
}
