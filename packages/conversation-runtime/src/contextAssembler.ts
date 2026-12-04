export type ExternalPromptContextInput = {
  currentText: string;
  persona?: string;
  chartGuidance?: string;
  groupContext?: string;
  contactDirectory?: string;
  skillRoute?: string;
  forgeWorkflow?: string;
  pluginContext?: string;
  budget?: number;
};

export const defaultExternalPromptBudget = 24_000;

/**
 * Engine-agnostic prompt assembler shared by external CLI adapters so they
 * receive the same conversation context (persona, unread group history,
 * contacts, skill routing, Forge workflow guidance and plugin context) as
 * native Codex turns while strictly keeping the current user text at the tail.
 */
export function assembleExternalPrompt(input: ExternalPromptContextInput): string {
  const budget = input.budget ?? defaultExternalPromptBudget;
  const persona = input.persona?.trim() ?? "";
  const base = persona ? `${persona}\n\n当前飞书消息：\n${input.currentText}` : input.currentText;
  if (base.length > budget) {
    throw new Error("prompt_too_large");
  }
  const optionalSections = [
    input.chartGuidance,
    input.groupContext,
    input.contactDirectory,
    input.skillRoute,
    input.forgeWorkflow,
    input.pluginContext
  ].map(section => section?.trim() ?? "").filter(Boolean);

  const accepted: string[] = [];
  let used = base.length;
  for (const section of optionalSections) {
    const addition = section.length + 2;
    if (used + addition <= budget) {
      accepted.push(section);
      used += addition;
    }
  }
  return accepted.length > 0 ? `${accepted.join("\n\n")}\n\n${base}` : base;
}
