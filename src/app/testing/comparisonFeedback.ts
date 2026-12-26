import type { TestFeedbackSession } from "@g-ai/tabs-ui/diagnostics";

interface ComparisonFeedbackOptions {
  document: Document;
  session: TestFeedbackSession;
  downloads: { create(blob: Blob): string; revoke(url: string): void };
}

/** Feedback for an interactive comparison that starts when the pilot uses its controls. */
export function mountComparisonFeedback({ document, session, downloads }: ComparisonFeedbackOptions) {
  const element = document.createElement("section");
  element.className = "foss-earth-test-feedback__step";
  element.setAttribute("aria-label", "Feedback");

  const label = document.createElement("label");
  label.className = "foss-earth-bug-report__field";
  label.style.width = "100%";
  label.textContent = "What did you notice?";
  const note = document.createElement("textarea");
  note.className = "foss-earth-parameter__text";
  note.rows = 2;
  note.style.width = "100%";
  note.maxLength = 20_000;
  label.append(note);

  const actions = document.createElement("div");
  actions.className = "foss-earth-choices";
  const buttonClass = "foss-earth-choice foss-earth-parameter__action";
  const save = document.createElement("button");
  save.type = "button";
  save.className = buttonClass;
  save.textContent = "Save note";
  const finish = document.createElement("button");
  finish.type = "button";
  finish.className = buttonClass;
  finish.textContent = "Download feedback";
  const download = document.createElement("a");
  download.className = buttonClass;
  download.textContent = "Download feedback file";
  download.download = `test-${session.plan.id}-feedback.json`;
  download.hidden = true;
  const status = document.createElement("p");
  status.className = "foss-earth-choices__note";
  status.setAttribute("role", "status");
  actions.append(save, finish, download);
  element.append(label, actions, status);

  let disposed = false;
  let objectUrl: string | null = null;
  let json: string | null = null;
  const start = (): void => { if (!disposed) session.start(); };
  const saveNote = (): void => {
    if (disposed || !note.value.trim()) return;
    start();
    session.note(note.value);
    note.value = "";
    status.textContent = "Note saved.";
  };
  const finishTest = async (): Promise<void> => {
    finish.disabled = true;
    save.disabled = true;
    try {
      if (json === null) {
        start();
        saveNote();
        note.readOnly = true;
        status.textContent = "Preparing your feedback…";
        const bundle = await session.finish();
        if (disposed) return;
        json = JSON.stringify(bundle, null, 2);
      }
      objectUrl = downloads.create(new Blob([json], { type: "application/json;charset=utf-8" }));
      download.href = objectUrl;
      download.hidden = false;
      finish.hidden = true;
      save.hidden = true;
      status.textContent = "Test ended. Share the downloaded JSON with the agent.";
      download.click();
    } catch {
      if (disposed) return;
      finish.disabled = false;
      save.disabled = json !== null;
      note.readOnly = json !== null;
      status.textContent = "Could not prepare the download. Try again.";
    }
  };
  const onFinish = (): void => { void finishTest(); };
  save.addEventListener("click", saveNote);
  finish.addEventListener("click", onFinish);

  return {
    element,
    start,
    destroy(): void {
      disposed = true;
      if (objectUrl !== null) downloads.revoke(objectUrl);
      save.removeEventListener("click", saveNote);
      finish.removeEventListener("click", onFinish);
      element.remove();
    },
  };
}
