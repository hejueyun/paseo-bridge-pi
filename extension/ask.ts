// Asks an ask_user_question questionnaire through pi's select/input dialogs, which is what Paseo answers.
// The wording of the lines follows rpc-fallback.ts of @juicesharp/rpiv-ask-user-question: Paseo's adapter for
// that plugin looks the options up by position, and for several choices sends "1,3".

export interface AskPrompt {
  toolCallId: string;
  questions: { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] }[];
}
export type Dialog = (request: { method: "select" | "input"; title: string; options?: string[]; placeholder?: string }) => Promise<string | undefined>;
type Answer = { questionIndex: number; optionIndexes?: number[]; text?: string };

/** The payload of `rpiv:ask-user:answer`, without the tool call's id. */
export async function askThroughDialogs(prompt: AskPrompt, dialog: Dialog): Promise<{ cancel: true } | { answers: Answer[] }> {
  const answers: Answer[] = [];
  for (const [questionIndex, { question, header, multiSelect, options }] of prompt.questions.entries()) {
    const title = `[${header}] ${question}`;
    const lines = options.map((option, i) => `${i + 1}. ${option.label} — ${option.description}`);
    if (multiSelect) {
      const typed = (await dialog({ method: "input", title: `${title}\n\n${lines.join("\n")}`, placeholder: "1,3; custom answer" }))?.trim();
      if (!typed) return { cancel: true };
      const [numbers, ...rest] = typed.split(";");
      const picked = [...new Set(numbers.split(/[,\s]+/).filter(Boolean).map((token) => (/^\d+$/.test(token) ? Number(token) - 1 : -1)))];
      const text = rest.join(";").trim();
      if (picked.every((i) => i >= 0 && i < options.length)) answers.push({ questionIndex, ...(picked.length ? { optionIndexes: picked } : {}), ...(text ? { text } : {}) });
      else answers.push({ questionIndex, text: typed });
      continue;
    }
    const other = `${options.length + 1}. Type something.`;
    let chosen = (await dialog({ method: "select", title, options: [...lines, other] }))?.trim();
    if (chosen === other) chosen = (await dialog({ method: "input", title }))?.trim();
    if (!chosen) return { cancel: true };
    const index = lines.indexOf(chosen) >= 0 ? lines.indexOf(chosen) : options.findIndex((option) => option.label === chosen);
    answers.push(index >= 0 ? { questionIndex, optionIndexes: [index] } : { questionIndex, text: chosen });
  }
  return { answers };
}
