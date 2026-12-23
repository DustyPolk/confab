import { useState } from "react";

import { Dialog } from "./ChannelSettingsDialogs";
import type { CreateTaskFormProps } from "./CreateTaskForm";
import { CreateTaskForm } from "./later-screens";

/** Makes a Task from a Message. Its form is loaded after the first screen. */
export function CreateTaskDialog(props: Omit<CreateTaskFormProps, "busy" | "onBusy">): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Create task" testId="create-task-dialog" busy={busy} onClose={props.onClose}>
      <CreateTaskForm {...props} busy={busy} onBusy={setBusy} />
    </Dialog>
  );
}
